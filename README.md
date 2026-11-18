# Mini DNS API

A local HTTP service that stores A and CNAME records and resolves alias chains. It answers queries from its own SQLite database. A dangling alias can be created before its target exists.

## Run

Use Node.js 24.22 or later. There are no packages to install.

```sh
npm test
npm start
```

The server listens at http://127.0.0.1:3000 and creates dns.sqlite in the working directory. PORT changes the port. DNS_DB accepts a writable file path shared with the cleanup worker. Restarting with the same file preserves records. Import mini-dns.postman_collection.json into Postman to run the example sequence.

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

## Design and asynchronous expiration

The composite primary key indexes records by owner and prevents exact duplicates. Each deletion takes the write lock before sampling the expiration clock. Each insertion takes a SQLite write transaction before checking existing types and walking alias targets. Two writers cannot each validate against the other's stale state and introduce a cycle. Resolution uses a single read snapshot and clock value across the entire chain. Traversal is iterative, with a visited set bounded by the chain length.

Expiration has two independent parts. Every operation applies the expiration timestamp, including conflict checks. A dedicated Node worker thread opens its own database connection and physically deletes up to 256 expired rows per transaction using a partial index on expiry. It runs at startup, waits 30 seconds after an ordinary sweep, and waits 10 milliseconds after a full batch to drain a backlog. One scheduled timeout after each sweep prevents overlapping jobs. Cleanup errors are logged and retried. SIGINT and SIGTERM drain HTTP requests and stop the worker. Restarting catches up using the stored deadlines. No external queue is needed because the database already contains all pending deadlines.

SQLite WAL allows reads during cleanup. Writes still serialize and synchronous database operations can occupy the HTTP event loop, particularly for long alias chains or large record sets. After startup, the request connection uses a zero busy timeout so a locked write fails immediately. The background worker can wait up to three seconds for the same lock on its own thread. This design targets a single host and a modest write load.

## AI disclosure

OpenAI Codex generated the initial implementation (records.js, server.js, cleanup.js), tests, package configuration, Postman collection and README from the assessment supplied by the candidate. Codex also implemented the edge-case fixes and regression tests and ran the suite locally. The candidate's independent review is pending.
