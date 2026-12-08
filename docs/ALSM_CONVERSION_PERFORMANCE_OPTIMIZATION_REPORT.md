# ALSM conversion performance optimization

Verified on 8 December 2026 in the local ALSM workspace. Backend and Java engine changes are on branch feature/conversion-performance-optimization in their respective repositories.

## Verified bottlenecks

The existing worker opened one JVM per COBOL job, even for jobs submitted together. The adapter copied and normalized the project tree for every execution. The Java CLI then copied and normalized the tree again, indexed it, and translated the selected program. The existing -only argument limited translation to the selected program but left both normalization and indexing on the execution path.

The adapter always requested scaffold output. It persisted program Java files and reports, while the export service assembled the runtime, Maven files, launcher, and deployment files. Partner bulk submission queried the screen and conversion history separately for each candidate and loaded eligible screens again before inserting jobs. Local storage wrote each file and created its parent directory sequentially.

The BMS/DSPF adapter already supplied a folder to Python. Each screen job reprocessed its complete upload and produced a bundle-wide router. The Python scripts did not expose reliable screen ownership metadata for every generated component and shared file.

## Execution and rollback

| Area | Previous path | Experimental path |
| --- | --- | --- |
| Scheduling | One BullMQ delivery and JVM per program | One bounded delivery and JVM for compatible programs. Every program retains its own MongoDB job, lease, generation, retry, result, and diagnostics |
| Source version | Worker read the project tree when each job began | Bulk submission records a SHA-256 manifest of the authorized published source tree |
| Node preparation | Each JVM launch received its own newly normalized source copy | The worker shares immutable prepared bytes for the same tenant, project, manifest, engine, and settings |
| Java preparation | Normalize and index per program execution | Normalize and index once per JVM. Program translation stays sequential |
| Code output | Scaffold was generated whenever the adapter launched Java | Experimental bulk code generation skips scaffold. The Validate & Build path keeps its single-program scaffold and verification |
| Publication | Sequential writes to a new reference | Bounded independent writes into staging, then a rename publishes the complete version |

The worker claims every delivery member independently. Only current lease holders execute. It uses the original generation and token for completion, failure, release, and recovery. A failed process can retry unsettled members. A partial report preserves completed members and writes diagnostics against the affected member. A cancelled or superseded job cannot publish a newer recorded result, and its peers can finish. A running JVM can continue producing artifacts for a cancelled member until it exits. The worker has no new authenticated cancellation endpoint.

Worker-health counters describe BullMQ deliveries. The operational job list continues to show individual program jobs and results.

The CLI selects exact source paths for batches. ProjectIndex still resolves PROGRAM-ID and dependencies from the full snapshot. The Java report identifies each successful program's directory and original source path. The backend verifies the path, folder, and file count before publishing the program's Java and individual JSON and Markdown reports. Output-folder collisions fail the affected selections. If two sources define the same PROGRAM-ID, the indexed source must match the queued source path for the worker to accept its result.

Set COBOL_BATCH_EXECUTION_ENABLED=false to return new submissions to the single-program path. Deploy the matching backend and Java jar before enabling batch submission. Keep the batch-aware worker and jar available while queued batch deliveries and retries with pinned sources drain. Manual retry creates a new delivery generation and keeps the original batch job's source manifest. Worker concurrency and batch size are independent. In Docker, the API produces queue entries with DISABLE_IN_PROCESS_WORKERS=true and the dedicated worker consumes them. Set the same variable on the API when starting a dedicated worker outside Docker.

## Prepared source and normalization

The manifest contains canonical relative paths plus content hashes for programs and copybooks. The prepared-cache key also includes the organization, project, Java jar SHA-256, tool configuration SHA-256, encoding, verification setting, package, and TypeScript normalizer version. The adapter checks scope and rechecks the bytes on a cache miss. A new upload produces a new manifest. An out-of-band change fails a cold read of the older manifest and leaves already verified warm bytes intact. Known source extensions and eligible extensionless dependencies are retained. Common VSAM data formats and other unrelated assets are excluded.

Projects with conflicting equal-depth copybooks, unsupported legacy references, or snapshots above 200 MiB or 10,000 files use the existing path. This preserves legacy copybook discovery behavior for ambiguous projects.

Each worker process uses a five-minute, 16-entry, 64 MiB cache with single-flight preparation. It keeps private output and source working directories for each JVM. The compact manifest is persisted independently for retries and follows the lifetime of the job records. Separate worker processes have independent caches.

Both normalizers perform overlapping CICS option and control-flow rewrites, DFHRESP expansion, separator and empty-sentence cleanup, and system support generation. The TypeScript pass round-trips raw bytes through Latin-1, supplies local DFHAID and DFHBMSCA stand-ins, and applies its existing handler/default rewrites. Java applies Free Format conversion, explicit charset or UTF-8/MS932 detection and warnings, DB2 handling, duplicate-paragraph handling, and additional COBOL syntax rewrites. Each pass retains its existing source-location and diagnostic behavior. The comparison did not establish equivalence, so both passes remain in use.

ProjectIndex now uses the same decoded source for classification, PROGRAM-ID, and CALL discovery. The Java run reuses the resulting index for all selected programs. COPY preprocessing remains program-scoped because COPY REPLACING, nested includes, source encoding, and symbol context can affect the result.

## Method and measurements

The supplied sample has 34 .cbl files and 47 .CPY files. The BMS folder has 17 .bms files. The separate DSPF case uses four .dspf fixtures from ALSM_TOOL. The host has an Intel Core i5-12400F with 12 logical processors and 31.8 GiB RAM. The benchmark used Node 22, Java 21, local MongoDB, and a dedicated local Redis 8 instance. It used the actual conversion service, MongoDB repositories, BullMQ worker, storage adapter, and Java/Python processes. Authorization and audit were fixture seams. Submission timings measure the service call without HTTP transport. End-to-end timings end when every individual job reaches a terminal state.

The original adapter included the workspace's existing JVM startup and heap flags. Both runs used two BullMQ execution slots and the same build-verification setting, which was disabled for that local workload. Cold means a new project and prepared-cache key. Warm means a repeated submission for the same project and inputs after the first run finished. Windows filesystem caches were not flushed. The two-project workload submits ten screens per project under separate organizations.

### End-to-end workload results

Each cold or warm value is the median of three runs. Launch counts include retries. The BMS and DSPF rows count Python launches.

| Workload | Baseline cold / warm | Optimized cold / warm | Overall median change | Launches per run, baseline → optimized | Completed / failed |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1 COBOL program | 7.09 / 7.27 s | 6.93 / 6.75 s | 3.5% faster | 3 → 3 | 0 / 1 |
| 5 COBOL programs | 8.37 / 8.15 s | 8.49 / 8.59 s | 4.4% slower | 7 → 3 | 4 / 1 |
| 10 COBOL programs | 14.75 / 14.44 s | 8.79 / 8.20 s | 41.7% faster | 16 → 6 | 7 / 3 |
| 34 COBOL programs | 47.14 / 47.24 s | 29.22 / 27.21 s | 40.2% faster | 42 → 13 | 30 / 4 |
| 2 projects × 10 COBOL programs | 26.02 / 26.40 s | 10.66 / 10.54 s | 59.7% faster | 32 → 12 | 14 / 6 |
| 17 BMS screens | 3.55 / 3.76 s | 3.30 / 3.32 s | 7.3% faster | 17 → 17 | 17 / 0 |
| 4 DSPF screens | 0.56 / 0.61 s | 0.54 / 0.54 s | 7.6% faster | 4 → 4 | 4 / 0 |

The 34-program median fell from 47.19 s to 28.21 s across six runs. Completed throughput rose from 0.64 to 1.06 programs/s. Regression tests and builds overlapped with the first optimized pair, which took 82.95 s cold and 56.40 s warm. Those samples are included. The four later full-project runs finished between 26.8 s and 29.2 s. The one-program workload selects ACCTVIEW and exercises the existing failure and retry path.

### Full-project worker, queue, and database measurements

| Metric | Original | Batch size 5 |
| --- | ---: | ---: |
| Median bulk service submission | 326 ms | 77 ms |
| Median / p95 queue-to-claim wait across attempts | 20.65 / 43.94 s | 8.97 / 45.85 s |
| Median / p95 external process duration | 1.69 / 3.66 s | 3.27 / 14.63 s |
| JVM launches per run | 42 | 13 |
| TypeScript normalizations, cold / warm | 42 / 42 | 1 / 0 |
| Java normalizations per run | 42 | 13 |
| Java index scans per run | 42 | 13 |
| Median backend preparation per execution | 116.8 ms | 61.2 ms |
| Median artifact storage per result | 4.8 ms | 4.1 ms |
| Median MongoDB commands / total driver time per run | 345 / 263 ms | 307 / 630 ms |
| Median Redis commands / total reported server time per run | 1,707 / 20.99 ms | 577 / 6.73 ms |

The batch path had a mean final-attempt processing duration of 8.28 s and a p95 of 21.32 s. The original run recorded process durations and queue-to-claim waits. Batch members share their JVM lifetime. The first contended pair raised the measured queue-wait tail. The lower MongoDB command count did not lower aggregate driver latency across these runs. The database count includes lifecycle writes and recovery queries. Redis timing comes from commandstats on its own instance. Every measured job reached a terminal state.

MongoDB executionStats chose the existing status and updatedAt index for the active-screen query when the fixture had no remaining active jobs. The query retains project and organization filters and reads only screen and input references. No index was added. This sample does not establish index selectivity under a busy multi-tenant queue.

### Instrumented phase comparison

A subsequent 34-program cold run on each path used the instrumented Java jar and current backend infrastructure. The legacy delivery run took 43.99 s and the batch delivery run took 25.41 s. These are diagnostic runs and add no samples to the primary comparison. Values are medians per process or storage operation.

| Stage | Legacy delivery | Batch delivery |
| --- | ---: | ---: |
| JVM uptime at Main entry | 56 ms | 56 ms |
| Backend source preparation | 108.9 ms | 53.2 ms |
| Backend normalization when it runs | 33.8 ms | 50.7 ms |
| Java normalization | 735.7 ms | 738.7 ms |
| Java project indexing | 133.5 ms | 132.2 ms |
| Java translation | 365.7 ms | 597.2 ms |
| Java scaffold generation | 23.2 ms | Skipped for this mode |
| Java report generation | 0.8 ms | 3.8 ms |
| Java temporary source cleanup | 12.5 ms | 11.9 ms |
| Backend temporary workspace cleanup | 10.9 ms | 9.8 ms |
| Peak sampled aggregate JVM RSS | 297 MiB | 295 MiB |
| Peak sampled JVM CPU | 2.98 logical cores | 2.46 logical cores |

The process sampler ran at roughly 450 ms intervals and measured Java processes. Its readings can miss shorter CPU or memory peaks. The original benchmark lacked Java phase and host-resource probes, so the instrumented pair supplies those measurements separately.

### Batch size and worker concurrency

The sweep used 10 COBOL programs, three cold repetitions per setting, and the same dataset and verification setting. The outcome was seven completed and three failed in every run.

| Batch size at concurrency 2 | Median time | JVM launches |
| ---: | ---: | ---: |
| 1 | 13.44 s | 16 |
| 2 | 10.21 s | 11 |
| 4 | 8.98 s | 9 |
| 5 | 8.23 s | 6 |
| 8 | 8.65 s | 6 |
| 10 | 9.21 s | 3 |

| Worker concurrency at batch size 5 | Median time | Completed/s | Median / p95 queue wait | p95 final-attempt processing | Peak sampled JVM RSS / CPU |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 9.98 s | 0.70 | 2.58 / 8.71 s | 2.78 s | 140 MiB / 1.37 cores |
| 2 | 8.23 s | 0.85 | 0.01 / 7.00 s | 2.80 s | 275 MiB / 2.50 cores |
| 4 | 8.27 s | 0.85 | 0.01 / 9.66 s | 2.76 s | 274 MiB / 2.65 cores |

Use batch size 5 and concurrency 2 for the local experiment. This sweep found no improvement from increasing concurrency to 4. The 10-program workload initially produces only two size-5 deliveries, so it does not saturate four worker slots. The local .env configured concurrency 2 and enabled the conversion worker. The isolated worker comparison used the specified concurrency in each run. There was no live API or dedicated conversion-worker deployment available to verify beyond the isolated runtime.

## Correctness and security

The initial golden comparison caught JVM state carrying over between programs. Naming counters shifted temporary variables and generated model accessors. The engine now resets the program-scoped visitor and naming state before each translation. The new Java tests compare a program translated second in one JVM to its standalone output and exercise two PROGRAM-IDs that map to the same Java output folder.

Across the baseline and optimized runs, 330 comparable completed program results contained 990 Java files with matching SHA-256 hashes. The full-project runs completed 30 programs and failed four in each condition. In the instrumented pair, all 30 successful JSON reports matched after normalizing upload IDs and paths and excluding the additive output directory. A separate two-program fixture compiled its standalone output and the same program artifact taken from a batch with Maven offline. Three generated Java files matched byte for byte. The corpus-wide side-by-side compile and downstream Division Mapping and Method Mapping checks were outside the measured comparison. The Windows timeout test verified that a descendant could not write its delayed marker after the tool timed out.

The authorization entry points and project scoping remain in place. The queue carries bounded job IDs and generations. A worker only loads source snapshots whose organization and project match the claimed records. Cache tests exercise tenant mismatch and source changes between submission and execution. No benchmark source was sent to AI providers.

## Regression checks

| Check | Result |
| --- | --- |
| ALSM_WEB_BE offline tests | 2,295 passed across 205 suites. 218 opt-in tests skipped |
| ALSM_WEB_BE final targeted rerun | 80 conversion, worker, cache, storage, and export tests passed |
| ALSM_WEB_BE lint and TypeScript | ESLint, TypeScript, and production build passed |
| Real MongoDB HTTP integration | Reproduced a project-list fixture mismatch on both the feature build and the unmodified baseline commit. The test expected three visible projects and received five |
| ALSM_TOOL_BE | 67 tests passed across 13 suites. Offline Maven packaging succeeded |
| ALSM_TOOL Python | 25 tests passed |
| ALSM_WEB_FE_1 | 386 tests passed. Lint completed with warnings and the production build passed |
| ALSM_WEB_FE_2 | 693 passed, one failed, and two skipped. The failure was the ConversionItemReviewPage AI Suggested Fix modal test. Lint completed with warnings and the production build passed |
| ALSM_WEB_FE_3 | 361 passed and 11 failed. The failures were in FieldMappingPage tests. Lint completed with warnings and the production build passed |

The backend worker tests covered retrying failed batch members independently, and source-cache tests covered tenant mismatch and changes after the manifest is recorded.

## CI follow-up

The queue HTTP integration test now passes 52 checks against an isolated MongoDB. The fixture verifies client project visibility separately from staff queue scope. Conversion job detail retains HTTP 404 for a foreign organization and HTTP 403 for an unassigned staff member within the authorized organization. The frontend follow-up fixed validation-tab resets during loading and completed the Field Mapping and resource-transfer test fixtures.

## Remaining work and acceptance

BMS and DSPF use bounded artifact reads and writes. Grouping their Python executions remains out of the experimental path because the existing result contract includes bundle-wide router and component output. Incremental result reuse remains deferred because copybook dependency fingerprints and generated-code edit history must be reconciled before reusing a published result.

The local performance experiment met its full-project throughput and generated-artifact comparison goals. Production acceptance remains open. The five-program workload was 4.4% slower, the full-project p95 queue wait was higher in the measured runs, and the small-workload and tail-latency findings still need production review. Full HTTP bulk latency, a real multi-worker crash and recovery exercise, and corpus-wide build and mapping parity were outside the completed verification. Leave experimental batching disabled by default.

## Modified files

| Repository | Files |
| --- | --- |
| ALSM_WEB_BE configuration and tooling | .env.example, src/app.module.ts, src/config/environment.validation.ts, scripts/benchmark-conversion.cjs |
| ALSM_WEB_BE application and domain | conversion-job.service.ts, conversion-job.types.ts, screen.types.ts |
| ALSM_WEB_BE execution | bullmq-conversion.queue.ts, conversion-worker.runner.ts, conversion-engine.router.ts, cobol-java-conversion.adapter.ts, cobol-source-snapshot.ts, bms-dspf-conversion.adapter.ts, conversion-tool-runner.util.ts |
| ALSM_WEB_BE persistence | conversion-job.schema.ts, mongo-conversion-job.repository.ts, mongo-screen.repository.ts, local-disk-storage.adapter.ts, map-files-concurrently.ts |
| ALSM_WEB_BE regression tests | cobol-source-snapshot.spec.ts, conversion-worker.runner.spec.ts |
| ALSM_TOOL_BE | Main.java, ProjectConverter.java, ProjectIndex.java, Cobol2Java.java, CobolFillTable.java, CobolRecode.java, ProjectBatchSelectionTest.java |

## Reproducing the experiment

Use the benchmark script from the backend repository with local MongoDB and a disposable Redis instance on loopback. Run the Java Maven package first. The benchmark requires its own Redis marker to keep it separate from any development queue. Set PERF_BATCH to true for batching or false for the current single-delivery path. PERF_BATCH_SIZE, PERF_CONCURRENCY, PERF_CASES, and PERF_REPEAT control the matrix. ALSM_PERFORMANCE_LOG=true enables Java phase timings. The default suite runs both cache conditions.

    docker run --rm -d --name alsm-conversion-benchmark-redis -p 127.0.0.1:16394:6379 redis:8-alpine redis-server --save "" --appendonly no
    docker exec alsm-conversion-benchmark-redis redis-cli SET alsm:conversion-benchmark:owner alsm-local-benchmark
    $env:PERF_OUT = Join-Path $env:TEMP 'alsm-perf-reproduction.json'
    $env:PERF_BATCH = 'true'
    $env:ALSM_PERFORMANCE_LOG = 'true'
    node -r ts-node/register scripts/benchmark-conversion.cjs
    docker stop alsm-conversion-benchmark-redis
