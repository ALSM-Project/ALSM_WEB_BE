require('reflect-metadata');
const { performance } = require('node:perf_hooks');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { ConfigService } = require('@nestjs/config');
const { Logger } = require('@nestjs/common');
const mongoose = require('mongoose');
const Redis = require('ioredis');
const source = '../src/modules/conversions';
const load = (name) => require(source + '/' + name);
const { MongoConversionJobRepository } = load('infrastructure/mongo-conversion-job.repository');
const { ConversionJobSchema } = load('infrastructure/conversion-job.schema');
const { MongoScreenRepository } = require('../src/modules/screens/infrastructure/mongo-screen.repository');
const { ScreenSchema } = require('../src/modules/screens/infrastructure/screen.schema');
const { LocalDiskStorageAdapter } = require('../src/shared/storage/local-disk-storage.adapter');
const runner = load('infrastructure/conversion-tool-runner.util');
const originalRun = runner.runConversionTool;
const normalizer = load('infrastructure/cics-source-normalizer');
const originalNormalize = normalizer.normalizeBundle;
let metrics;
const originalRemove = fs.rm;
fs.rm = async (target, options) => {
  if (typeof target !== 'string' || !path.basename(target).startsWith('alsm-conversion-')) {
    return originalRemove(target, options);
  }
  const active = metrics;
  const start = performance.now();
  try { return await originalRemove(target, options); }
  finally { active?.cleanup.push(performance.now() - start); }
};
runner.runConversionTool = async (...args) => {
  const active = metrics;
  const start = performance.now();
  const output = await originalRun(...args);
  active.process.push(performance.now() - start);
  active.javaNormalize += (output.stdout.match(/^Normalized \d+ file/gm) || []).length;
  active.javaIndex += (output.stdout.match(/^Pass 1: indexing/gm) || []).length;
  for (const [, phase, duration] of output.stdout.matchAll(/^ALSM_PERF (\w+) (\d+(?:\.\d+)?)$/gm)) {
    (active.javaPhases[phase] ??= []).push(Number(duration));
  }
  return output;
};
normalizer.normalizeBundle = (...args) => {
  const start = performance.now();
  try { return originalNormalize(...args); }
  finally { metrics.normalize.push(performance.now() - start); }
};
const { ConversionJobService } = load('application/conversion-job.service');
const { BullMqConversionQueue } = load('infrastructure/bullmq-conversion.queue');
const { ConversionWorkerRunner } = load('infrastructure/conversion-worker.runner');
const { CobolJavaConversionAdapter } = load('infrastructure/cobol-java-conversion.adapter');
const { CobolSourceSnapshot } = load('infrastructure/cobol-source-snapshot');
const { BmsDspfConversionAdapter } = load('infrastructure/bms-dspf-conversion.adapter');
const { ConversionEngineRouter } = load('infrastructure/conversion-engine.router');
const { ScreenSourceType, ScreenStatus } = require('../src/modules/screens/domain/screen.types');
const { ConversionType } = require('../src/modules/projects/domain/project.types');
const id = () => new mongoose.Types.ObjectId().toString();
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function filesIn(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files = [];
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) files.push(...await filesIn(p));
    else if (e.isFile()) files.push(p);
  }
  return files;
}
async function fixture(dir, re) {
  const files = (await filesIn(dir)).filter((f) => re.test(f));
  return Promise.all(files.map(async (f) => ({relativePath: path.basename(f), content: await fs.readFile(f)})));
}
async function redisStats(redis) {
  const info = await redis.info('commandstats');
  const fields = [...info.matchAll(/:calls=(\d+),usec=(\d+),/g)];
  return fields.reduce((s, f) => [s[0] + +f[1], s[1] + +f[2]], [0, 0]);
}
async function main() {
  if (!process.env.PERF_OUT) throw Error('Set PERF_OUT to a local path for the benchmark JSON');
  Logger.overrideLogger(false);
  const redisPort = Number(process.env.PERF_REDIS_PORT || 16394);
  const redis = new Redis(redisPort, '127.0.0.1', {
    connectTimeout: 3000, maxRetriesPerRequest: 1, retryStrategy: () => null,
  });
  try {
    if (await redis.get('alsm:conversion-benchmark:owner') !== 'alsm-local-benchmark') {
      throw Error('The benchmark requires its own disposable Redis instance');
    }
  } catch (error) {
    redis.disconnect();
    throw error;
  }
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'alsm-perf-'));
  const storage = new LocalDiskStorageAdapter(new ConfigService({STORAGE_ROOT: root}));
  const conn = await mongoose.createConnection('mongodb://127.0.0.1:27017', {
    dbName: 'alsm_perf_' + crypto.randomUUID().replaceAll('-', ''),
    monitorCommands: true,
  }).asPromise();
  const jobModel = conn.model('ConversionJob', ConversionJobSchema);
  const screenModel = conn.model('Screen', ScreenSchema);
  await Promise.all([jobModel.init(), screenModel.init()]);
  let capture = false;
  let activeFilter;
  conn.getClient().on('commandStarted', (event) => {
    if (capture && event.commandName === 'find' && event.command.find === 'conversion_jobs' &&
        event.command.projection?.inputReference === 1) activeFilter = event.command.filter;
  });
  conn.getClient().on('commandSucceeded', (event) => {
    if (capture) {
      const row = metrics.mongo[event.commandName] ??= [0, 0];
      row[0]++;
      row[1] += event.duration;
    }
  });
  const jobs = new MongoConversionJobRepository(jobModel);
  const screens = new MongoScreenRepository(screenModel);
  const user = id();
  const projects = new Map();
  const orgs = new Map();
  const config = new ConfigService({
    CONVERSION_WORKER_ENABLED: true,
    CONVERSION_WORKER_CONCURRENCY: +(process.env.PERF_CONCURRENCY || 2),
    CONVERSION_VERIFY_BUILD: false,
    CONVERSION_TOOL_TIMEOUT_MS: 120000,
    TOOL2JAVA_JAR_PATH: path.resolve(process.env.PERF_JAR || '../ALSM_TOOL_BE/target/akaBatch-1.0.jar'),
    PYTHON_EXECUTABLE: 'py',
    REDIS_HOST: '127.0.0.1',
    REDIS_PORT: redisPort,
    COBOL_BATCH_EXECUTION_ENABLED: process.env.PERF_BATCH === 'true',
    COBOL_CONVERSION_BATCH_SIZE: +(process.env.PERF_BATCH_SIZE || 5),
  });
  const rawWrite = storage.writeFiles.bind(storage);
  storage.writeFiles = async (...args) => {
    const start = performance.now();
    try { return await rawWrite(...args); }
    finally { if (capture) metrics.storage.push(performance.now() - start); }
  };
  const diagnostics = { create: async () => undefined };
  const snapshot = new CobolSourceSnapshot(config, storage);
  const prepareSnapshot = snapshot.prepare.bind(snapshot);
  snapshot.prepare = async (...args) => {
    const start = performance.now();
    try { return await prepareSnapshot(...args); }
    finally { metrics.prepare.push(performance.now() - start); }
  };
  const cobol = new CobolJavaConversionAdapter(config, storage, diagnostics, screens, snapshot);
  if (cobol.prepareSources) {
    const prepare = cobol.prepareSources.bind(cobol);
    cobol.prepareSources = async (...args) => {
      const start = performance.now();
      try { return await prepare(...args); }
      finally { metrics.prepare.push(performance.now() - start); }
    };
  }
  const router = new ConversionEngineRouter(new BmsDspfConversionAdapter(config, storage, diagnostics), cobol);
  const queue = new BullMqConversionQueue(config);
  const worker = new ConversionWorkerRunner(config, jobs, router, screens, queue);
  const service = new ConversionJobService(jobs, queue, {
    getForOrganization: async (projectId, orgId) => {
      if (projects.get(projectId).organizationId !== orgId) throw Error('Scope mismatch');
      return projects.get(projectId);
    }
  }, { resolve: async (_, __, projectId) => orgs.get(projectId) }, { require: () => undefined },
  { append: async () => undefined }, screens, {}, snapshot);
  const oldCompleted = jobs.markCompleted.bind(jobs);
  const oldFailed = jobs.markFailed.bind(jobs);
  const oldProcessing = jobs.markProcessing.bind(jobs);
  let settled = new Set();
  jobs.markCompleted = async (...a) => { const v = await oldCompleted(...a); if (v) settled.add(a[0]); return v; };
  jobs.markFailed = async (...a) => { const v = await oldFailed(...a); if (v) settled.add(a[0]); return v; };
  jobs.markProcessing = async (...a) => {
    const v = await oldProcessing(...a);
    if (v && capture) metrics.wait.push(v.startedAt.getTime() - v.createdAt.getTime());
    return v;
  };
  async function makeProject(files, ext, type, sourceType) {
    const org = {id: id()};
    const project = {id: id(), organizationId: org.id, conversionType: type};
    orgs.set(project.id, org);
    projects.set(project.id, project);
    const ref = await storage.writeFiles('sources/' + project.id, files);
    const listings = [];
    for (const f of files.filter((f) => ext.test(f.relativePath)).sort((a,b) => a.relativePath.localeCompare(b.relativePath))) {
      listings.push(await screens.create({
        organizationId: org.id, projectId: project.id, createdBy: user, name: f.relativePath,
        inputReference: ref, status: ScreenStatus.READY, sourceType,
      }));
    }
    return { ...project, screens: listings };
  }
  const cobolFiles = await fixture('../ALSM_COBOL_SRC', /\.(cbl|cpy)$/i);
  const bmsFiles = await fixture('../ALSM_COBOL_SRC/bms', /\.bms$/i);
  const dspfFiles = await fixture('../ALSM_TOOL/py/convert2fe/dspf_src', /\.dspf$/i);
  const makeCobol = () => makeProject(cobolFiles, /\.cbl$/i, ConversionType.COBOL_TO_JAVA, ScreenSourceType.COBOL);
  const raw = [];
  try {
    worker.start();
    await delay(250);
    const requested = process.env.PERF_CASES || '1,5,10,34,dual,bms,dspf';
    const repeat = +(process.env.PERF_REPEAT || 3);
    for (const workload of requested.split(',')) {
      for (let iteration = 1; iteration <= repeat; iteration++) {
        const ps = workload === 'bms' ? [await makeProject(bmsFiles, /\.bms$/i, ConversionType.BMS_DSPF_TO_FRONTEND, ScreenSourceType.BMS)]
          : workload === 'dspf' ? [await makeProject(dspfFiles, /\.dspf$/i, ConversionType.BMS_DSPF_TO_FRONTEND, ScreenSourceType.DSPF)]
          : workload === 'dual' ? [await makeCobol(), await makeCobol()] : [await makeCobol()];
        for (const condition of (process.env.PERF_COLD_ONLY ? ['first'] : ['first', 'repeat'])) {
          metrics = { process: [], prepare: [], normalize: [], storage: [], cleanup: [], wait: [], mongo: {}, javaNormalize: 0, javaIndex: 0, javaPhases: {} };
          settled = new Set();
          const redisBefore = await redisStats(redis);
          const startedAt = new Date().toISOString();
          const cpuBefore = process.cpuUsage();
          const start = performance.now();
          capture = true;
          const results = await Promise.all(ps.map((p) => service.startBulkForPartner(user, p.organizationId, p.id, {
            screenIds: p.screens.slice(0, workload === 'dual' ? 10 : +workload || p.screens.length).map((s) => s.id),
          })));
          const submitted = performance.now() - start;
          const refs = results.flatMap((r) => r.jobs);
          while (settled.size < refs.length && performance.now() - start < 300000) await delay(25);
          const elapsed = performance.now() - start;
          capture = false;
          const redisAfter = await redisStats(redis);
          const out = { workload, iteration, condition, startedAt, submitted, elapsed, ...metrics,
            nodeCpuMicroseconds: process.cpuUsage(cpuBefore), nodeProcessPeakRssKiB: process.resourceUsage().maxRSS,
            redis: redisAfter.map((v,i) => v - redisBefore[i]), statuses: {}, artifactHashes: {},
            processing: [], reports: {} };
          if (activeFilter && iteration === 1 && condition === 'repeat') {
            const plan = await jobModel.find(activeFilter).select({ screenId: 1, inputReference: 1, _id: 0 }).explain('executionStats');
            const { totalKeysExamined, totalDocsExamined, nReturned } = plan.executionStats;
            out.activeScreenQuery = { totalKeysExamined, totalDocsExamined, nReturned, winningPlan: plan.queryPlanner.winningPlan };
          }
          for (const p of ps) {
            const records = await jobs.listByProject(p.id, p.organizationId);
            for (const record of records.filter((j) => refs.some((r) => r.id === j.id))) {
              out.statuses[record.status] = (out.statuses[record.status] || 0) + 1;
              if (record.startedAt && record.completedAt) out.processing.push(record.completedAt - record.startedAt);
              if (record.resultReference && workload !== 'bms' && workload !== 'dspf') {
                const artifacts = await storage.readFiles(record.resultReference);
                const screen = p.screens.find((s) => s.id === record.screenId);
                out.artifactHashes[ps.indexOf(p) + '/' + screen.name] = Object.fromEntries(
                  artifacts.filter((f) => f.relativePath.endsWith('.java')).map((f) =>
                    [f.relativePath, crypto.createHash('sha256').update(f.content).digest('hex')]));
                const reportFile = artifacts.find((f) => f.relativePath === 'conversion_report.json');
                if (reportFile) {
                  const { projectRoot, ...report } = JSON.parse(reportFile.content);
                  out.reports[ps.indexOf(p) + '/' + screen.name] = {
                    ...report,
                    succeeded: report.succeeded?.map(({ file, outputDirectory, ...program }) => ({
                      ...program, file: path.posix.basename(file),
                    })),
                    normalizedFiles: Object.fromEntries(Object.entries(report.normalizedFiles ?? {})
                      .map(([file, changes]) => [path.posix.basename(file), changes])),
                  };
                }
              }
            }
          }
          raw.push(out);
          await fs.writeFile(process.env.PERF_OUT, JSON.stringify(raw, null, 2));
          console.log(JSON.stringify({workload, iteration, condition, submitted: Math.round(submitted), elapsed: Math.round(elapsed), launches: metrics.process.length, statuses: out.statuses}));
          if (refs.length !== settled.size) throw Error('Workload failed to settle');
        }
      }
    }
  } finally {
    await worker.onModuleDestroy();
    await queue.onModuleDestroy();
    await redis.quit();
    await conn.dropDatabase();
    await conn.close();
    await fs.rm(root, { recursive: true, force: true });
  }
}
main().catch((error) => { console.error(error); process.exit(1); });
