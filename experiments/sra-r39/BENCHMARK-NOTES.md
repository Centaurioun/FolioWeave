# SRA-EXP-03 benchmark notes

Runtime: Node v22.24.0, `darwin-arm64`, 15 reported logical CPUs. `benchmark.mjs` starts a fresh child process for every strategy and scenario. The dataset consists only of synthetic plan-shaped records.

Compared strategies:

1. `scan`: global Map values scan, project filter, deterministic sort, page slice.
2. `sorted`: project-local Map plus sorted ID array; retrieval touches one page, insertion searches then shifts the ordered array.
3. `sortOnRead`: project-local Map; each read materializes and sorts all records in the selected project.

Scenario matrix:

- Selected project fixed at 100 records; unrelated projects 0, 10, 100, or 1,000, each with 100 records.
- Selected project 100, 1,000, or 10,000 records; 10 unrelated projects with 100 records each.
- Page size 50, 50 warm-up reads and 200 measured reads per child, plus 100 insertion samples.

Selected observations from `BENCHMARK.json`:

- At 100 selected and 100,000 unrelated records, global scan visited 100,100 records; sorted project bucket visited 50; project Map plus sort-on-read visited 100. p95 read times were approximately 0.542 ms, 0.035 ms, and 0.035 ms respectively in that run.
- At 10,000 selected and 1,000 unrelated, global scan visited 11,000, sorted bucket visited 50, and sort-on-read visited 10,000. Read p95 was approximately 0.267 ms, 0.032 ms, and 0.235 ms respectively.
- At the 100,100-record case, construction took about 73 ms for scan, 90 ms for sorted buckets, and 73 ms for sort-on-read. RSS deltas were about 48, 42, and 37 MiB in the captured run. These are process observations, not enforced limits.

Limits: one machine and one run; no disk-backed repository or API transport; no confidence intervals; synthetic record size and serialization only; V8 GC and scheduler noise; timings are not product guarantees. The in-memory bucket reduces unrelated-project read work while increasing initialization and retained index cost. The sorted array's insertion shifts remain O(n) within a project. Further repeated benchmark runs and mutation-heavy workload data are needed before choosing an implementation.
