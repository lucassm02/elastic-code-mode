# Elastic Code Mode

Investigate logs, traces, latency regressions, and dependencies, and create alert rules and dashboards in Kibana. Codex and Claude Code expose the same 13 MCP tools. For direct access in Node.js, import `elastic.mjs` for reads, `investigate.mjs` for analysis, or `kibana-authoring.mjs` for authoring. Each service enforces the permissions of the configured identity.

## Getting started

Elastic Code Mode runs on Windows and Linux with Node.js 22 or later. Clone the repository and run the setup commands from the project root in PowerShell 7+ on Windows or Bash on Linux.

```powershell
git clone https://github.com/lucassm02/elastic-code-mode.git
cd elastic-code-mode
```

1. Run `node --version` in the environment that will run the MCP server. The server uses Node.js built-in modules.
2. Keep all the `.mjs` modules together at a stable path. Your MCP client starts the server from its registered location.
3. Have the Elasticsearch and Kibana base URLs, Kibana space ID, and read credentials ready. Connect to your VPN if the services are internal.

## Configure the connection

Create `.elastic-code-mode.json` in the home directory of the user running the server. On Windows the default path is `%USERPROFILE%\.elastic-code-mode.json`. On Linux it is `$HOME/.elastic-code-mode.json`. A server running inside WSL uses the Linux user's home directory. The server reads the file at startup. Use URLs reachable from that environment and include any reverse proxy path prefix.

```json
{
  "ELASTICSEARCH_URL": "https://elastic.example.com:9200",
  "ELASTICSEARCH_API_KEY": "encoded-elasticsearch-api-key",
  "KIBANA_URL": "https://kibana.example.com",
  "KIBANA_API_KEY": "encoded-api-key-accepted-by-kibana",
  "KIBANA_SPACE": "default",
  "APM_INDICES": "traces-apm*,apm-*,logs-*"
}
```

On Windows, edit the file with `notepad.exe (Join-Path $HOME '.elastic-code-mode.json')`. On Linux, create the file with owner-only permissions before adding credentials, then open it in your editor:

```bash
touch "$HOME/.elastic-code-mode.json"
chmod 600 "$HOME/.elastic-code-mode.json"
vi "$HOME/.elastic-code-mode.json"
```

Save the file as UTF-8 JSON and restart the client after changing it. Use the `encoded` API key value supplied by Elastic. The server adds the authentication prefix.

The file stores credentials in plain text. Restrict access to your user account. You can also set the properties as environment variables for the MCP process or point `ELASTIC_CODE_MODE_CONFIG` at another file. For basic authentication, replace the relevant API key with `ELASTICSEARCH_USER` and `ELASTICSEARCH_PASSWORD` or `KIBANA_USER` and `KIBANA_PASSWORD`. For a private certificate authority, set `NODE_EXTRA_CA_CERTS` in the Node.js environment before startup.

Grant `read` and `view_index_metadata` on the indices you want to inspect. Cluster inspection and CAT indices may require `monitor` privileges on the cluster and indices. Kibana access depends on the space and resource privileges. Set `APM_INDICES` to include your deployment’s data streams and aliases, including application logs correlated by `trace.id`.

## Space, write access, and display time zone

Add the following properties to your existing configuration file or set them as environment variables. Restart the MCP client after changing the file.

```json
{
  "KIBANA_SPACE": "default",
  "KIBANA_WRITE_ACCESS": "all",
  "DISPLAY_TIME_ZONE": "UTC"
}
```

| Setting | Behavior |
| --- | --- |
| `KIBANA_SPACE` | Default space for Kibana resources. Supply `space` on an individual read or write to override it, including `"default"` when your configured space is different. Use `kibana` with `resource: "spaces"` to list accessible spaces. Elasticsearch searches use index privileges independently of Kibana spaces. |
| `KIBANA_WRITE_ACCESS` | `read` (default), `rules`, `dashboards`, or `all` (both authoring tools). The named setting only activates operations in this client. Kibana must separately authorize the identity in the target space. |
| `DISPLAY_TIME_ZONE` | Persistent MCP display preference. Defaults to `UTC`. Use `BRT` or `America/Sao_Paulo` for Brasília time, or supply another IANA zone. |

Ask **“Show timestamps in BRT for this session”** or **“Save BRT as my default time zone across sessions.”** The second request uses `setTimeZone` with `scope: "profile"` and stores the preference in `.elastic-code-mode-timezone.json` in the current user's home directory. Use the same command with UTC to switch back. For a single response pass `timeZone: "BRT"`. Precedence is per-call override, session preference, saved user preference, configuration, then UTC. Each successful tool response includes its display zone. For example, `2026-11-27T01:48:54.216Z` displays as `2026-11-26T22:48:54.216-03:00` in São Paulo. Query bounds, sort keys, cursors, rule parameters and editable saved object attributes retain their original values. Raw JavaScript client calls return source values. Use `displayResult(value, resolveZone("BRT"))` from `time-display.mjs` for a localized JavaScript presentation.

## Register with Codex

From the project root, register the server, check the script path, and open a new Codex chat.

**Windows (PowerShell)**

```powershell
codex mcp add elastic-code-mode -- (Get-Command node.exe).Source (Resolve-Path ./server.mjs).Path
codex mcp get elastic-code-mode
```

**Linux (Bash)**

```bash
codex mcp add elastic-code-mode -- "$(node -p 'process.execPath')" "$PWD/server.mjs"
codex mcp get elastic-code-mode
```

## Register with Claude Code

Run the commands for your operating system from the project root. User scope makes the server available across your local projects. Both clients can use the same credentials file when running as the same OS user.

**Windows (PowerShell)**

```powershell
claude --version
$elasticServer = (Resolve-Path ./server.mjs).Path
$elasticNode = (Get-Command node.exe).Source
claude mcp add --transport stdio --scope user elastic-code-mode -- $elasticNode $elasticServer
claude mcp get elastic-code-mode
```

**Linux (Bash)**

```bash
claude mcp add --transport stdio --scope user elastic-code-mode -- "$(node -p 'process.execPath')" "$PWD/server.mjs"
claude mcp get elastic-code-mode
```

Start `claude` in your project and open `/mcp` to check the connection. Ask **“Use elastic-code-mode to list the data views in my Kibana space and check Elasticsearch cluster health.”** These two requests exercise each service independently. To remove the Claude Code registration, run `claude mcp remove --scope user elastic-code-mode`. [Claude Code MCP reference](https://code.claude.com/docs/en/mcp)

## Investigate a slow request

1. **Find the transaction.** Ask “Find transactions from the checkout service in the last 30 minutes. Sort them by duration and show their names, types, transaction IDs, and trace IDs.” Skip this step if you already have the ID.
2. **Choose the scope.** Use `kind: "transaction"` for documents carrying a specific `transaction.id`. To follow a request across services, use the returned `trace.id` with `kind: "trace"`.
3. **Rank the spans.** Ask “Which five spans took the longest in trace T? Include the service, operation, type, subtype, and duration in milliseconds.” Substitute your trace ID for T.
4. **Follow the sequence.** Ask “Show the transactions and spans in start order and identify each event’s parent, including parents in other services.” Start times come from `@timestamp` and parent links from `parent.id`. Siblings can overlap, and a parent’s duration can include its children. Adding these durations can count the same interval twice.
5. **Inspect the slowest span.** Ask for its region, environment, destination, and nearby errors or logs in the same trace. Use `tracePage` or `search` for the original document.

### Trace analysis arguments

Example `analyzeTrace` request, with a placeholder for your trace ID:

```json
{
  "id": "TRACE_ID",
  "kind": "trace",
  "top": 5,
  "offset": 0,
  "limit": 50,
  "fields": ["service.environment", "labels.region", "span.destination.service.resource", "transaction.sampled"]
}
```

| Result | Interpretation |
| --- | --- |
| `counts` | Documents read, transactions, spans, and spans without a valid duration. Correlated logs contribute to the document count. |
| `slowestSpans` | Ranking across the entire result set. The reader converts `span.duration.us` or ECS `event.duration` (nanoseconds) to milliseconds. Spans without a duration still appear in the sequence. |
| `sequence` | Transactions and spans ordered by start time, with zero-based position, ID, service, name, type, duration, and any requested fields present. Spans may include subtype and action. |
| `parentStatus` | `observed` means the parent was found, `missing` means a parent ID has no matching event in the result, and `unspecified` means the event has no parent ID. |
| `nextOffset` | If numeric, pass it as `offset` on the next call. Each analysis opens a fresh index snapshot. Use `tracePage` to keep the same snapshot while paging. |

Defaults are the ten slowest spans and up to 100 sequence rows. Set `limit: 0` for counts and rankings only. Maximum values are 100 for `top`, 500 for `limit`, and 20 paths for `fields`. The tool recognizes Elastic APM events whose `processor.event` is `span` or `transaction`. Rankings use recorded duration, including child operations. Retention, sampling, instrumentation, permissions, and index selection affect coverage. [Elastic APM span fields](https://www.elastic.co/guide/en/apm/server/current/exported-fields-apm-span.html)

## MCP tool reference

| Tool | Purpose and arguments |
| --- | --- |
| `setTimeZone` | Set `timeZone` for this session or save it across restarts with `scope: "profile"`. |
| `manageRule` | Create, update, enable, or disable an alert rule in the selected space. |
| `manageDashboard` | Create a dashboard with library or inline panels, or update its saved object attributes using the current version. |
| `investigate` | Run one of the 23 investigation modes below. Returns the executed query, coverage, and results. |
| `getDependencies` | Find callers, destinations, and paths, with examples of outgoing calls and receiving transactions. |
| `analyzeDependencyImpact` | Compare dependency edges across periods and relate downstream failures to entry transaction outcomes. |
| `inspect` | Choose `health`, `indices`, `resolve`, `mappings`, `settings`, or `cluster_settings` as the `resource`. Use `index` to narrow index operations. |
| `kibana` | Choose `status`, `spaces`, `data_views`, `data_view`, `rules`, `rule`, `rule_types`, `connectors`, `dashboards`, `dashboard`, or `library`. Pass `id` for one resource and `space` to override the default. For rules, dashboard lists and library items, use `page` and `perPage` (default 20, maximum 100). |
| `logs` | Filter by `index`, `since`, `until`, `service`, `text`, and `size`. |
| `search` | Pass an `index` and a Query DSL `body`. Select fields with `_source` and summarize results with `aggs`. |
| `analyzeTrace` | Supply `id` and optionally `kind`, `index`, `fields`, `top`, `limit`, and `offset`. |
| `tracePage` | Supply `id`, `kind`, and optionally `index`, `size` (1–500), and the previous page’s `cursor`. |
| `closeCursor` | Pass the cursor’s `pit` to release an unfinished read. |

## Chat examples

### Create and edit in Kibana

For dashboards, grant dashboard write access in the target space and read access to the referenced library items and data. For alerting, the rule type and its consumer determine the required feature privileges. The rule needs access to the indices it evaluates. Actions also need access to their connectors. Ask your Elastic administrator to grant these privileges to the identity behind the Kibana credential. A 403 from Kibana identifies a server-side authorization failure. [Kibana alerting APIs](https://www.elastic.co/docs/api/kibana/group/endpoint-alerting)

**Dashboard example.** First ask for `resource: "library"` in the desired space. Use a returned Lens ID to create a dashboard:

```json
{
  "operation": "create",
  "space": "payments",
  "id": "gateway-overview",
  "attributes": {"title": "Gateway overview", "description": "Payment operations"},
  "libraryPanels": [{"type": "lens", "id": "EXISTING-LENS-ID"}]
}
```

Read it back with `kibana` using `resource: "dashboard"`, its ID, and the same space. To edit its title, call `manageDashboard` with `operation: "update"`, `id`, `space`, the returned saved object `version`, and `attributes: {"title":"New title"}`. Omitted attributes stay intact. For a panel edit, use valid Kibana `panelsJSON` and carry forward the corresponding references. On a version conflict, fetch the latest object before editing again. Dashboard authoring targets Kibana 9.3.x through the documented legacy saved objects API. [Saved object update API](https://www.elastic.co/docs/api/kibana/operation/operation-put-saved-objects-type-id)

**Rule example.** List `rule_types` in the target space to check available types, authorized consumers and action groups. This index threshold rule checks every minute for more than 10 error logs in five minutes. It starts disabled and has no notification actions.

```json
{
  "operation": "create",
  "space": "payments",
  "id": "payment-log-errors",
  "body": {
    "name": "Payment error log count",
    "rule_type_id": ".index-threshold",
    "consumer": "alerts",
    "enabled": false,
    "schedule": {"interval": "1m"},
    "params": {
      "index": ["logs-*"], "timeField": "@timestamp",
      "aggType": "count", "groupBy": "all", "thresholdComparator": ">",
      "threshold": [10], "timeWindowSize": 5, "timeWindowUnit": "m",
      "filterKuery": "service.name: paymentgateway-api-gateway and log.level: error"
    },
    "actions": [], "tags": ["payments"]
  }
}
```

Use `manageRule` with `operation: "enable"` or `"disable"`, the same ID and space to control execution. For `update`, submit the native rule update body, including the schedule, parameters and actions you intend to retain. To deliver notifications, use an existing connector from `resource: "connectors"` and an action group supported by the rule type. Creating a rule defines the condition; Kibana generates alert instances when it evaluates that condition. Providing your own stable ID on create lets you look it up after an interrupted request. [Kibana rule creation API](https://www.elastic.co/docs/api/kibana/operation/operation-post-alerting-rule-id)

### Read and investigate

- “Which indices and data streams match `logs-*`? Show the mapping for `service.name`.”
- “Group errors by service for the last 30 minutes and show one example message per service.”
- “Look up this transaction ID, extract its trace ID, and read all pages. Show the sequence of services, spans, and errors.”

`search` accepts an Elasticsearch Search API body and returns the original response, including aggregations, totals, and timeout indicators. `logs` uses ECS fields and defaults to up to 100 events. Use `search` for custom schemas.

`tracePage` preserves the returned documents and sorts by timestamp with a point-in-time (PIT) tiebreaker. Resubmit the cursor with the same ID, kind, and index until `cursor: null`. If you stop early, pass `pit` to `closeCursor`. The cursor expires after two minutes of inactivity. Restart the read if it expires. The results cover retained, visible documents in the selected indices. Cross-service correlation uses `trace.id`.

## Code Mode in JavaScript

Save this example as `summary.mjs` next to `elastic.mjs`, or adjust the import path. Run `node ./summary.mjs YOUR_TRACE_ID`. The generator reads every page and releases the snapshot when iteration ends. This example counts events by service without printing every document.

```js
import { events } from './elastic.mjs';

const counts = new Map();
for await (const { _source } of events({ kind: 'trace', id: process.argv[2] })) {
  const service = _source.service?.name ?? _source['service.name'] ?? '(unknown service)';
  counts.set(service, (counts.get(service) ?? 0) + 1);
}
console.table(Object.fromEntries(counts));
```

To print the three longest spans without the full sequence, run this command in PowerShell or Bash:

```powershell
node --input-type=module -e "import { analyzeTrace } from './elastic.mjs'; const r = await analyzeTrace({id:process.argv[1],top:3,limit:0}); console.table(r.slowestSpans);" YOUR_TRACE_ID
```

## Advanced investigations

Open a new Codex chat or reconnect the server in Claude Code to refresh the tool list. Ask a question in natural language or pass one of the following `mode` values to `investigate`.

### A single request

| Mode | What it shows |
| --- | --- |
| `waterfall` | Pass `traceId` to see relative start, parent, duration, own time, and uncovered intervals. Own time subtracts the union of visible direct-child intervals inside the parent. The candidate critical chain follows the last contained child to finish at each level. Check for parallel or asynchronous work before drawing causal conclusions. |
| `quality` | Find duplicate IDs, missing parents, invalid durations, spans outside the parent interval, and signs of sampling or dropped spans. An asynchronous child may legitimately finish after its parent. |
| `traceDiff` | Compare `traceId` (before) with `otherTraceId` (after). Events are aligned by service, operation, type, subtype, destination, and occurrence number. Results include added and removed calls and duration changes. |
| `errorStory` | See the first observed failure, propagation, candidate retries, entry outcome, and correlated logs. Set `spanId` to focus on an exact link. Logs without a trace ID may be matched approximately by service within five seconds. |

### Compare requests and periods

| Mode | What it shows |
| --- | --- |
| `period` | Compare counts, failures, mean latency, and p50/p95/p99 by operation. Results include traffic share, the effect of traffic mix on the mean, changes within operations, and estimated total excess time in milliseconds. Negative excess time indicates a reduction. |
| `baseline` | Compare the same UTC window across 1–8 prior weeks using `weeks`. Returns weekly volumes and the empirical range of observed p95 values. |
| `onset` | Find the first two consecutive degraded intervals relative to the reference window. Set `minutes`, `factor` (default 1.5), and `minCount` (default 5). The series includes empty intervals, volumes, and examples. |
| `versions` | Compare versions by environment, service, and operation. The `simultaneous` result covers intervals in which at least two versions received traffic. |
| `instances` | Examine concentration by node, pod, or host. Pass field names in `fields` to compare zones or replicas. Results include volume, error rate, percentiles, and examples. |
| `metrics` | Specify numeric `fields` and an `index` pattern covering both metrics and transactions. Compare bucket means with p95 latency, inspect peaks and the first rise of at least 50%, and check Pearson correlation when at least three paired buckets have sufficient variance. |
| `examples` | Find typical, near-p95, and failed traces, plus examples of each observed trace shape. |

Pass `since` (inclusive) and `until` (exclusive) as ISO 8601 timestamps with a time zone. Period analyses default to the last 30 minutes. Omitting both bounds on a trace-specific analysis searches the available history. Use `compare: "previous"`, `"day"`, or `"week"` for a reference window of equal duration. Set `previousSince` and `previousUntil` for explicit bounds, including when local time has changed. For completed periods, supply two absolute timestamps in the past.

### Patterns, databases, errors, and messaging

| Mode | What it shows |
| --- | --- |
| `patterns` | Compare slow and typical traces for an operation, or use `cohort: "error"` to group failed entries. Set `slowMs` or use the observed p95. Use `n` and `maxN` for lengths of 2–12 spans. The analysis counts parent–child chains and nonoverlapping sibling sequences. Inspect occurrences, distinct traces per cohort, prevalence differences, examples, shapes, and the first position where the most common operations differ. |
| `repetitions` | Find possible N+1 calls and retries grouped by trace, transaction, parent, service, destination, and normalized operation. Review repetition counts, overlap, occupied time, and intervals between attempts. Results identify retries inferred from a preceding failure. |
| `database` | Compare normalized database queries across periods. Inspect frequency, duration per execution, and summed span time to distinguish changes in cost from changes in volume. |
| `errors` | Group by Elastic error key or normalized message, type, cause, and available stack frames. Inspect hourly history, versions, services, and first and last occurrences observed in the selected windows. |
| `masked` | Find successful entries with an internal failure or observed retry. Inspect examples for recovery, fallback, or an independent parallel failure. |
| `messages` | Correlate publishing and consumption by message ID. Use `messageFields` for custom fields. Inspect explicit cross-trace links, queue time, processing time, repeated consumption, and redelivery flags. A conversation ID can group several messages. Check the documents before concluding that delivery was duplicated. |
| `business` | Pass `businessField` and `businessValue` to look up an order, NSU, or other exact identifier. Returns matches and expands up to 1,000 discovered trace IDs within the window and budget. Choose a field mapped for exact matching. |
| `fields` | Inspect mapping types, search and aggregation capabilities, document coverage, and example values. Use `fields` for custom metadata. Capabilities come from the field capabilities API. Coverage is measured over the documents read. |

### Dependencies

Ask **“Which Gateway operations called Provider A directly or indirectly? Open an example of each path.”** In `getDependencies`, set `destination` to find callers, `origin` to inspect outbound calls, or both to search for paths. Use `service` and `operation` to select the entry transaction. Omit them to include entries from multiple services.

```json
{
  "origin": "Gateway",
  "destination": "Provider A",
  "environment": "prod",
  "since": "2026-11-26T14:00:00-03:00",
  "until": "2026-11-26T14:30:00-03:00",
  "aliases": {"api.provider-a.example": "Provider A"}
}
```

| Result | How to use it |
| --- | --- |
| `edges` | Compare callers, source operations, destinations, environments, call volume, distinct traces, failures, p95, and examples per pair. An exit span identifies its recorded target. A parent link to a receiving transaction lets you compare both sides using `deltaMs`. |
| `observedPaths` | Follow direct or indirect paths reconstructed through parent links within one trace. Each hop includes its evidence. |
| `asyncPaths` | Follow a producer, queue when identified, and consumer, including across traces. Results preserve the field and value used for correlation. |
| `composedPaths` | Explore possible routes built from edges across multiple traces. The search explores up to five hops and reports its budget. |
| `conditionalUsage` and `ordering` | Compare exposed entries, calls per entry, and timing between consecutive calls. Select an entry service and operation to measure usage for that operation. |
| `messages` mode | Inspect messaging alongside the dependency graph. Correlation fields and span links can connect separate traces. |

Use `analyzeDependencyImpact` with the same filters and `compare` to investigate an incident. It compares new, missing, and existing edges, counts exposed and failed entries, and shows observed recoveries and candidate retries or fallbacks. The time series relates edge health to entry outcomes and volume. Use the `dependencies`, `dependenciesDiff`, and `impact` modes for these analyses through `investigate`.

For example, a failed call to Provider A followed by a successful call to B under the same parent is a fallback candidate. Check the evidence against application behavior. If only the caller is instrumented, you can measure caller-observed time. Separating network time from remote execution requires additional evidence.

### Generate a reproducible report

`report` returns Markdown in `result.markdown` with the time window, per-operation metrics, IDs, filters, executed queries, and coverage. Set `KIBANA_URL` and pass a `dataViewId` covering the relevant indices to include Discover document links. Run the following as an `.mjs` file alongside the modules to save the report locally.

```js
import { writeFile } from 'node:fs/promises';
import { investigate } from './investigate.mjs';

const args = {
  mode: 'report', service: 'Gateway', environment: 'prod',
  since: '2026-11-26T14:00:00-03:00', until: '2026-11-26T14:30:00-03:00',
  compare: 'previous', maxDocs: 20000, maxPages: 50
};
const { result, complete, coverage } = await investigate(args);
await writeFile('incident.md', result.markdown, 'utf8');
console.log({ complete, coverage });
```

### Query budgets and interpretation

- `maxDocs` caps documents across the investigation (default 5,000, maximum 100,000). `maxPages` caps pages (default 30, maximum 1,000). `maxSeconds` controls when new pages can start (default 45, maximum 600). An in-flight request or snapshot cleanup can extend past that deadline. The reader reserves part of the budget for reference and correlation queries.
- Each search uses a PIT sorted by ascending timestamp. `coverage` includes the index, query, eligible documents, documents read, pages, and distinct observed traces. `complete: false` means at least one search was incomplete. A chronological cutoff can bias percentiles and patterns. Narrow the window or index selection, or increase the budget.
- `limit` caps example tables (default 25, maximum 250). Search completeness applies to the query. Retention, sampling, instrumentation, and window boundaries can still leave a trace with missing parents or children.
- `query` accepts an additional Query DSL filter applied before reconstruction. Filtering documents by span type, service, or message ID can remove events needed for the graph. To scope an entry operation while retaining downstream calls, use the `service` and `operation` arguments.
- For large pattern searches, start with small `n` and `maxN` values and select the relevant service and operation. Timestamps, durations, and outcomes use Elastic APM/ECS fields. Supply custom metric, business ID, and messaging fields according to your mappings.

### Run the tests

From the project root, run both suites. The first exercises every investigation mode against simulated Elasticsearch responses. The second starts the MCP process over stdio and uses a temporary loopback HTTP server. Both use test data.

```powershell
node ./tests/investigation-test.mjs
node ./tests/test-elastic.mjs
```

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| The MCP client connects, but the first query asks for a URL | Verify the JSON filename and location in the profile of the user running the client. Restart the process after editing the file. |
| HTTP 401 or 403 | Check the credential for the requested service, its expiration, and index or space privileges. If cluster monitoring is restricted, try a search on an authorized index. |
| Connection or certificate failure | Check the VPN, host, port, proxy prefix, and CA. The server accepts remote HTTPS and loopback HTTP. |
| Documents are returned but there are no spans | Inspect `_source` with `tracePage`. Check `processor.event`, APM index patterns, and `transaction.sampled`. Use `search` with the actual field names for custom schemas. |
| A transaction query returns a missing parent | Repeat the lookup by `trace.id` to include the calling service. Check index coverage and retention if the parent is still missing. |
| Claude Code cannot find the server | Run `claude mcp get elastic-code-mode` as the same user. Verify the Node.js and script paths, then inspect the connection in `/mcp`. |

## Migrate from Elastic Reader

Register `elastic-code-mode` in your client and verify the connection. If the old registration is still present, run `codex mcp remove elastic-reader` or `claude mcp remove --scope user elastic-reader` in the corresponding client.

For an explicit configuration path, the server checks `ELASTIC_CODE_MODE_CONFIG` first and then the legacy `ELASTIC_READER_CONFIG`. Otherwise, it uses `.elastic-code-mode.json` in your user profile and falls back to `.elastic-reader.json`. Rename the configuration file in your profile to adopt the new name.
