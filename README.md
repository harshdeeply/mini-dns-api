# Mini DNS API

A local HTTP service that stores A and CNAME records and resolves alias chains. It answers queries from its own SQLite database. A dangling alias can be created before its target exists.

## Run

Use Node.js 24.22 or later. Node runs the TypeScript source directly. Install the pinned development tools to check types.

```sh
npm ci
npm run typecheck
npm test
npm start
```

The server listens at http://127.0.0.1:3000 and creates dns.sqlite in the working directory. PORT changes the port. DNS_DB accepts a writable file path shared with the cleanup worker. Restarting with the same file preserves records. Import [the Postman collection](mini-dns.postman_collection.json) into Postman to run the example sequence.

## Technology choices

| Choice | Why it fits this assessment | Tradeoff |
| --- | --- | --- |
| Strict TypeScript | A and CNAME records form a discriminated union. After validation, IPv4 addresses and hostnames have distinct types, so mixing them up is a compiler error. Checking the tests and worker code uses the same rules as the API. | Types disappear at runtime. HTTP payloads still enter as unknown and undergo validation before reaching SQLite. |
| Node.js 24.22+, ES modules and `node:http` | The runtime provides HTTP, SQLite, worker threads, TCP sockets and tests. The service has no runtime package dependencies. `npm ci` installs the compiler and Node type definitions for development. Six routes are small enough for explicit routing. | The application owns routing, validation and HTTP error mapping. |
| SQLite through `node:sqlite`, in WAL mode | Checking for a duplicate or a CNAME cycle and inserting the record must succeed as one operation. A write transaction gives those checks a consistent view, including when another writer is active. A disk file also lets a reviewer test restart recovery. | SQLite serializes writers. The request connection immediately returns 503 on lock contention so a waiting writer cannot stall unrelated requests. Long synchronous queries can still occupy the event loop. |
| Worker thread for TTL cleanup | SQLite deletion is synchronous. A separate thread and database connection let cleanup wait for a lock without blocking HTTP. Stored deadlines already describe the work due after a restart. | The service needs a shared, writable database file. More frequent or larger sweeps reclaim space sooner but increase write contention. |
| Asynchronous file I/O and newline-delimited JSON for query logs | A single batched append handles many queries. One JSON object per line can be consumed incrementally, and a slow disk need not delay a DNS response. | A bounded queue prioritizes availability. Analytics can miss events during overload, write failure or abrupt shutdown. |
| Nonblocking TCP probes via `node:net` | An A record identifies an IP but says nothing about the application protocol. A configured TCP port gives the operator a concrete, inexpensive availability signal. | A successful connection only establishes reachability. Each running process has its own health view. |
| `node:test` and an importable Postman collection | An injected clock makes exact TTL boundaries testable without sleeps. Real sockets and independent SQLite connections exercise recovery and lock contention. Postman gives reviewers a repeatable HTTP walkthrough. | The automated suite verifies local behavior. Hosted capacity and latency require separate measurements. |

## Assumptions and their consequences

| Assumption | Why it was made and what it means |
| --- | --- |
| The API owns a private collection of hostnames. | Resolution consults the local database exclusively so results are reproducible offline. A missing owner or dangling alias returns 404. Clients may create aliases before their targets, which makes provisioning order flexible. |
| Names have one canonical spelling. | Case and a single trailing dot do not change identity. ASCII labels of 1–63 characters and names up to 253 characters keep validation predictable. Single-label names are allowed for local services. Raw Unicode, wildcard labels, and IPv4 literals as owners are rejected. Record types use uppercase; A values use dotted-decimal IPv4. |
| Each populated hostname has one or more distinct A values or one CNAME. | A unique key rejects duplicate records. Following the prospective alias chain inside the write transaction prevents cycles across concurrent inserts. Resolution returns every eligible final address in lexical order. Listing shows the owner's own records so operators can inspect an alias independently of its target. |
| TTL controls each record's lifetime in this service. | The assessment asks for record removal on expiration. An omitted TTL keeps the record indefinitely. An explicit TTL is a positive whole number of seconds. A read samples the clock once across a chain so all hops use the same deadline. Filtering at read time preserves exact expiry even when cleanup is late. The host clock supplies time; transfers that preserve absolute deadlines assume aligned clocks. |
| A backup transfers configured records page by page. | A page limit bounds request size and write-lock duration. A conflict rolls back the page so a caller can fix it and retry. Absolute deadlines prevent restoring an almost-expired record with a fresh lifetime. Temporarily unhealthy addresses remain in the export because they may recover. Pages have independent snapshots; writes and natural expiration can change a running export. |
| Failover selects among configured addresses. | One unreachable port may reflect a transient fault, so exclusion requires two failures. One success restores service promptly. Filtering answers preserves the record for recovery. Unchecked addresses start eligible to avoid a startup outage. If every address is known unhealthy, 503 lets the caller distinguish an outage from an unknown name. Only operator-configured targets are probed because a client-supplied record does not authorize outbound monitoring. |
| Query logs support best-effort analytics. | The response path takes priority over exact event counts. Only resolution requests that reach response completion are logged. List, import and write operations are outside that metric. The logged fields are the requested name, completion timestamp and HTTP status. Retention and rotation belong to the operator. |
| The deployment is a trusted, single-host assessment environment with modest write traffic. | Loopback binding lets a reviewer exercise mutating endpoints locally without credentials. The database and query log require writable storage; preserving them across restarts requires a persistent volume. Health checks and cleanup advance while the process is running. A shared public demo would need an access policy and a host or storage design that supports these assumptions. |
| Clients send bounded JSON requests. | A 16 KiB limit for single records and 1 MiB for bulk imports bound memory use. Rejecting unknown record fields catches mistakes such as `TTL` that would otherwise create a permanent record. DELETE requires exactly one type and value to identify the intended record. |

## Endpoints

Run these in order with the server running.

```sh
base=http://127.0.0.1:3000/api/dns
curl -i "$base" -H 'Content-Type: application/json' -d '{"hostname":"app.test","type":"A","value":"192.0.2.1"}'
curl -i "$base" -H 'Content-Type: application/json' -d '{"hostname":"www.test","type":"CNAME","value":"app.test","ttl":300}'
curl -i "$base/www.test"
curl -i "$base/www.test/records"
curl -i -X DELETE "$base/app.test?type=A&value=192.0.2.1"
```

| Request | Success |
| --- | --- |
| POST /api/dns | 201 with hostname, type, value and an ISO UTC createdAt timestamp |
| GET /api/dns/www.test | 200 with {"hostname":"www.test","resolvedIps":["192.0.2.1"],"recordType":"CNAME","pointsTo":"app.test"} |
| GET /api/dns/www.test/records | 200 with {"hostname":"www.test","records":[{"type":"CNAME","value":"app.test"}]} |
| DELETE /api/dns/app.test?type=A&value=192.0.2.1 | 204 with an empty body |

Direct address resolution returns recordType A and omits pointsTo. A chain reports its first alias target and the final addresses. Listing always returns records owned by the requested hostname. Names are lowercase ASCII with an optional final dot. Types are uppercase. Optional ttl is a positive integer in seconds, up to 2147483647. Omit it for permanent records. POST rejects unrecognized fields. DELETE requires exactly one type and one value.

Errors have the shape `{"error":"Record already exists."}`. Invalid input gives 400, an absent record or dangling resolution gives 404, and a duplicate, type conflict or cycle gives 409. Unsupported methods return 405, oversized bodies 413, and unsupported media types 415. A busy database returns 503 with a Retry-After header of one second.

## Bulk import and export

Bulk import/export is the selected good-to-have. The three senior features are TTL expiration, asynchronous query logging, and health-based failover.

```sh
curl -s http://127.0.0.1:3000/api/dns/bulk/export > page.json
# Use a separate destination instance with its own DNS_DB.
curl -i http://127.0.0.1:3001/api/dns/bulk/import -H 'Content-Type: application/json' --data-binary @page.json
```

GET returns `{"records":[...],"next":null}`. When next is populated, request the next page with `?after=<next>`. Each page holds up to 1,000 active records, including temporarily unhealthy addresses. Each page has its own read snapshot. Pause writes to minimize changes between pages. TTLs can still expire during export. TTL records carry their absolute Unix millisecond deadline in expiresAt so a transfer preserves their lifetime.

POST accepts a records array in a JSON object, up to 1,000 records and 1 MiB per request. Each record supports the standard create fields or the exported expiresAt in place of ttl. A successful import returns 201 with imported and expired counts. Already-expired rows are skipped. A malformed row, duplicate, conflict or cycle rolls back the entire page and reports the zero-based row index. Reimporting an existing live record returns 409.

## Query logging

Every completed hostname resolution enqueues its timestamp, requested hostname and HTTP status. A single asynchronous file writer appends newline-delimited JSON to dns-queries.log (override with DNS_QUERY_LOG). Analytics can aggregate this file by hostname or status. Logging flushes every 250 ms or at 128 events, with one write in flight. Up to 4,096 additional events can wait in memory. Overflow and failed batches are dropped and reported to stderr so storage delays cannot hold up DNS responses. Graceful shutdown drains the queue. A hard crash can lose buffered events. Operators manage file retention.

## Health checks and automatic failover

Configure the IPv4 addresses you operate and the TCP service port that represents availability. For example, start a local TCP service on port 8080 and run:

```sh
DNS_HEALTH_TARGETS='{"127.0.0.1":8080}' npm start
```

The scheduled background task starts immediately, checks up to eight configured addresses concurrently with a one-second timeout, and schedules its next sweep ten seconds after completion. Nonblocking TCP I/O needs no dedicated worker thread. Two consecutive failed connections remove that address from subsequent resolution answers, including answers reached through aliases. Remaining eligible addresses serve as failover targets. If all addresses are unhealthy, resolution returns 503. One successful connection restores eligibility. Record listing and export preserve the configured addresses throughout an outage.

Probe targets are operator-controlled. Adding an A record alone never initiates outbound traffic. With an empty target map, all live addresses remain eligible. Health is tracked per IP in process memory and starts eligible after restart. TCP reachability measures the configured port and does not verify application-level correctness.

## Design and asynchronous expiration

The composite primary key indexes records by owner and prevents exact duplicates. Each deletion takes the write lock before sampling the expiration clock. Each insertion takes a SQLite write transaction before checking existing types and walking alias targets. Two writers cannot each validate against the other's stale state and introduce a cycle. Resolution uses a single read snapshot and clock value across the entire chain. Traversal is iterative, with a visited set bounded by the chain length.

Expiration has two independent parts. Every operation applies the expiration timestamp, including conflict checks. A dedicated Node worker thread opens its own database connection and physically deletes up to 256 expired rows per transaction using a partial index on expiry. It runs at startup, waits 30 seconds after an ordinary sweep, and waits 10 milliseconds after a full batch to drain a backlog. One scheduled timeout after each sweep prevents overlapping jobs. Cleanup errors are logged and retried. SIGINT and SIGTERM drain HTTP requests and stop the worker. Restarting catches up using the stored deadlines. No external queue is needed because the database already contains all pending deadlines.

SQLite WAL allows reads during cleanup. Writes still serialize and synchronous database operations can occupy the HTTP event loop, particularly for long alias chains or large record sets. After startup, the request connection uses a zero busy timeout so a locked write fails immediately. The background worker can wait up to three seconds for the same lock on its own thread. This design targets a single host and a modest write load.

## AI disclosure

OpenAI Codex generated the API and record store ([server.ts](server.ts), [records.ts](records.ts)), the TTL worker ([cleanup.ts](cleanup.ts)), tests, package configuration, Postman collection and README from the assessment supplied by the candidate. Codex generated the bulk endpoints, query logger, health monitor, their tests and documentation. The candidate independently reviewed the implementation before the TypeScript migration. Codex implemented the edge-case fixes and regression tests, migrated the API, workers and tests to strict TypeScript, and ran the typecheck and tests locally.
