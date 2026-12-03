# music-connections

Music Connections v1 is a small open protocol that lets music apps (libraries, players, review aggregators) exchange data per user, by capability, through pull-based change feeds. This package holds the protocol types, zod schemas (exportable as JSON Schema), the cursor codec, a feed-page builder, a pull client and a conformance suite.

- Pull only: no webhooks. Consumers poll a cursor-based change feed.
- Per user: a user links their account on one service to their account on another.
- Linking is approved in the browser (OAuth 2.0 authorization code with PKCE), scoped per capability, and revocable.
- Albums are keyed on the MusicBrainz release-group MBID, and every item also carries artist and title so unmatched items stay useful.

## 1. Discovery

Each service serves, unauthenticated, `GET /.well-known/music-connections`:

```json
{
  "protocol": "music-connections/1",
  "service": "example-service",
  "version": "1.0.0",
  "auth": { "authorize": "/connect/authorize", "token": "/connect/token", "register": "/connect/register" },
  "provides": { "critic-scores": "/mc/v1/critic-scores", "identity": "/mc/v1/identity" },
  "consumes": ["ratings", "collection", "identity"]
}
```

`provides` maps each capability the service serves to the path of its feed. `consumes` lists capabilities it can read from others. Two services exchange data only where one side's `provides` meets the other's `consumes`. Paths may be absolute paths on the same origin or absolute http(s) URLs. Unknown capability names are ignored.

## 2. Linking

1. The user gives the consumer the provider's base URL (for example `https://music.example`).
2. The consumer fetches the manifest and registers itself as an OAuth client at `auth.register` (client name, redirect URI). A provider accepts registration only from hosts on its allow-list: by default loopback and private-network address ranges. A public host needs HTTPS and an explicit administrator "trust this service" setting on the provider.
3. The consumer redirects the user to `auth.authorize` using the authorization code flow with PKCE (S256 only). The user signs in if needed and sees a consent screen naming the client, its host and the requested scopes.
4. The code is exchanged at `auth.token` for an access token (1 hour) and a refresh token. Refresh tokens rotate on every use; reuse of a rotated refresh token revokes the whole token family.
5. Because the protocol is pull-only, each direction needs its own token. After approval a provider may offer to "link back", which runs the same flow in the other direction. Each direction is revocable independently.

### Scopes

Scopes are per capability and verb:

`critic-scores:read`, `ratings:read`, `collection:read`, `listens:read`, `identity:read`, `wantlist-suggestions:read`, `wantlist-suggestions:write`.

A feed request whose token lacks the matching scope is refused with `403`.

### Tokens and transport

- Tokens are opaque random strings. Providers store only hashes; clients store tokens sealed.
- Tokens never appear in logs, URLs or error messages.
- Requests send `Authorization: Bearer <token>` and `User-Agent: <service>/<version> (music-connections/1)`.
- Plain HTTP is acceptable only on allow-listed private networks. Public hosts use HTTPS.
- Providers should rate-limit per token (for example 60 requests per minute) and answer `429` or `503` with `Retry-After`.

## 3. Feed contract

Every capability exposes the same feed:

```
GET <provides[capability]>?since=<cursor>&limit=500
Authorization: Bearer <token>

200 { "items": [ { "key": "...", "op": "upsert" | "delete", "updated_at": "<ISO 8601>", "data": { ... } | null } ],
      "next": "<cursor>", "more": true | false }
```

- Feeds contain only the authenticated user's data.
- The cursor is opaque to consumers. Omit `since` for a full snapshot. Page through by sending back `next` until `more` is `false`. If a page is empty, `next` echoes the cursor you sent.
- `key` identifies the item within the capability. `op: "delete"` is a tombstone and has `data: null`.
- Every page may carry `"kind": "<kind>@<version>"`, for example `"kind": "ratings@1"`. A page without it is version 1 of the requested capability. Consumers that predate labels ignore the field.
- On `/mc/v1` a provider sends only version 1 of each kind (label `<cap>@1` or no label); higher versions travel only on `/mc/v2`.
- A cursor is never too old by its age alone. A feed that has not changed for months still hands back an old cursor, and that cursor has missed nothing.
- Providers keep tombstones for at least 90 days. After that a provider may purge them, under these rules:
  - Purge a tombstone only when no live (`upsert`) row of the same person and feed has a `changed_at` at or before it. Otherwise the cursor of a fresh full re-read would sit behind the purge point.
  - When you purge, record the newest purged `changed_at` per person and feed, and pass it to `parseSince` as `purgedThrough`.
- A cursor at or before that point gets `410 Gone`. Only a reader who really missed a delete sees it. The consumer discards its cursor, re-reads a full snapshot and reconciles by key.
- A malformed cursor gets `400`. A missing or invalid token gets `401`.
- Consumers skip items that fail validation instead of failing the whole feed. Unknown fields are ignored and dropped, as are unknown capabilities.
- Every `data` object nests the album reference under `album`: `{ "rg_mbid": "<uuid>" | null, "release_mbid"?: "<uuid>", "discogs_master_id"?: <int>, "discogs_release_id"?: <int>, "artist": "...", "title": "..." }`. Capability fields sit beside `album`, not inside it. A complete `ratings` item:

```json
{
  "key": "rating-42",
  "op": "upsert",
  "updated_at": "2026-10-15T10:00:00.000Z",
  "data": {
    "album": { "rg_mbid": "11111111-2222-4333-8444-555555555555", "artist": "Example Artist", "title": "Example Album" },
    "rating": 8,
    "rating_raw": "4",
    "scale": "0-5",
    "favorite": false,
    "rated_at": "2026-10-01T00:00:00Z"
  }
}
```
- Each capability publishes its JSON Schema at `/mc/v1/schema/<capability>.json`, unauthenticated.

### Capabilities

| Capability | Typical direction | `data` fields (beyond the album reference) |
|---|---|---|
| `critic-scores` | review service to library | `aggregate { score, tier, review_count }`; `reviews [{ source, score, score_raw, url, published_at }]`; `critic_ratings [{ outlet, score, score_raw }]`. Scores are 0 to 10 plus the raw string. No review text. |
| `ratings` | library to review service | `rating` (0 to 10), `rating_raw`, `scale` (for example a 0 to 5 scale mapped times two), `favorite`, `rated_at` |
| `collection` | library to review service | `formats [{ kind: vinyl, cd, cassette, digital or other; detail? }]`, `acquired_at?` |
| `listens` | library to review service | daily aggregate per album: `date` (`YYYY-MM-DD`), `count`, `formats []` |
| `identity` | both | `local_key`, `provenance` (`manual`, `embedded` or `auto`), `confidence` (0 to 1) |
| `wantlist-suggestions` | review service to library | `reason` (a human sentence), `score` (0 to 10 or null), `suggested_at` |

Direction is a convention, not a rule: any service may provide or consume any capability.

### Wantlist decisions

With scope `wantlist-suggestions:write` a consumer reports the user's choice:

```
POST <provides["wantlist-suggestions"]>/<key>/decision
Content-Type: application/json

{ "decision": "accepted" | "dismissed" }
```

The provider stops suggesting that album and may treat a dismissal as a negative taste signal.

### Identity rules (recommended for consumers)

- An incoming `identity` item with provenance `manual` or `embedded` and confidence of at least 0.9 may fill a gap, where the local item has no MBID yet.
- Anything else, or any disagreement with an existing local match, should become a suggestion in a local review queue showing both sides' evidence.
- Never overwrite an existing local match.

### Safety rules for consumers

Validate every inbound item against its schema. URLs must be absolute http(s) URLs with a host, or same-origin absolute paths. Text is length-capped. Never render inbound text as HTML.

## 4. Versioning

- Within `/mc/v1`, changes are additive only: new optional fields and new capabilities. Consumers ignore and drop what they do not know.
- A breaking change ships as `/mc/v2` together with a new `protocol` value in the manifest.
- On `/mc/v1` every page is version 1 of its kind (label `<kind>@1` or no label). Higher kind versions need `/mc/v2`.
- A service may re-read a peer's manifest periodically. Newly advertised capabilities should never be granted silently; they need a fresh approval.

## 5. Kinds, versions and mappings

### Kinds and versions

A kind is a named data shape. Each capability is a standard kind with the same name (`listens`, `ratings`). An app may define its own kinds, named `<app-id>.<name>`, for example `myapp.wantlist`.

- A name part is a lowercase letter followed by up to 63 lowercase letters, digits or `-`. An app id is one name part (`myapp`). A standard kind name is one name part. An app kind name is two name parts joined by exactly one dot.
- A version is written `kind@n`, for example `listens@2` or `myapp.wantlist@1`. `n` is an integer from 1 to 9999 (`MAX_KIND_VERSION`) with no leading zero, so two references are the same exactly when their strings are equal. A reference longer than 140 characters (`MAX_KIND_REF_LENGTH`) is refused unread.
- On `/mc/v1` every page is version 1 of its kind (label `<kind>@1` or no label). Higher versions need `/mc/v2`.

```ts
import { kindRef, parseKindRef, isKindRef, isKindName, isAppKind, kindOwner, isAppId } from "music-connections";

kindRef("listens", 2);              // "listens@2"; throws TypeError on a bad name or version
parseKindRef("myapp.wantlist@1");   // { kind: "myapp.wantlist", version: 1 }; null for anything else
isKindRef("listens@02");            // false
isAppKind("myapp.wantlist");        // true
kindOwner("myapp.wantlist");        // "myapp"; null for a standard kind
isAppId("myapp");                   // true
```

### Mappings

A mapping turns data of one kind version into another: `{ "from": "listens@2", "to": "listens@1", "ops": [ ... ] }`. It is data only: 1 to 50 ops (`MAX_MAPPING_OPS`) from the six below (`MAPPING_OPS`), with no expressions, no scripts and no network. `from` and `to` must differ. Ops run in list order.

| Op | Example | Effect |
|---|---|---|
| `rename` | `{ "op": "rename", "path": "plays", "to": "count" }` | Renames the key under the same parent. `to` is one name segment, never `*`. |
| `move` | `{ "op": "move", "from": "when.day", "to": "date" }` | Moves the value to another path, creating plain-object parents. Neither path may use `*`. |
| `drop` | `{ "op": "drop", "path": "source" }` | Deletes the key. |
| `default` | `{ "op": "default", "path": "formats", "value": [] }` | Sets the value only when the key is absent. The value is JSON of at most 1024 bytes (`MAX_DEFAULT_VALUE_BYTES`). |
| `map_values` | `{ "op": "map_values", "path": "formats.*.kind", "table": { "lp": "vinyl" }, "otherwise": "keep" }` | Replaces a string, number or boolean by its entry in the table (at most 200 scalar entries). `otherwise: "drop"` deletes an object field with no entry; array elements are kept. |
| `convert_unit` | `{ "op": "convert_unit", "path": "rating", "from": "score-0-5", "to": "score-0-10" }` | Converts a number between two units of one group (4.5 becomes 9), rounded to 6 decimals. |

Units (`UNITS`): the score group `score-0-1`, `score-0-5`, `score-0-10`, `score-0-100`, and the duration group `ms`, `s`, `min`, `h` (1500 `ms` becomes 1.5 `s`). A conversion never leaves its group.

Path rules:

- A path is 1 to 8 dot-separated segments (`MAX_PATH_DEPTH`). A segment is a field name (`[a-z_][a-z0-9_]{0,63}`, never `__proto__`, `constructor` or `prototype`) or `*`.
- `*` appears at most once and fans out over the elements of an array only. It is the one repetition in a mapping, and the size of the data bounds it, not the mapping. `rename`, `drop` and `default` may not end with `*`; `map_values` and `convert_unit` may.
- A field name reads only an own key of a plain object, never an inherited one. `map_values` looks up only the table's own keys.
- A path that reaches nothing is a no-op, never an error.

Reading and applying:

- `parseMapping(raw)` returns the mapping, or null when it breaks any rule. `MappingSchema` is the zod schema behind it. A parsed mapping stores copies (the table, and the `default` value as its JSON round trip), so later changes to the raw input do not reach it.
- `applyMappings(data, chain)` runs a chain over one item's data on a copy and never changes its input. It returns `{ ok: true, data }`, or `{ ok: false, reason }` with a fixed reason: `"not an object"`, `"item cannot be copied"` for data nested too deep to copy, or `"mapping cannot be applied"` for a hand-built mapping that breaks the format (a `default` value that cannot be copied, `ops` that is not a list). It never throws. `default` inserts a fresh copy of its value each time, so items never share it.

### Who converts

- The receiver converts. A provider sends its own kind version (on `/mc/v2`; on `/mc/v1` it sends only version 1); the receiver maps it to the version it reads.
- An app's own mappings apply only to its own kinds. `acceptAppMappings(appId, raw)` keeps a mapping only when `from` is one of that app's kinds and `to` is a standard kind or another of its own, and drops the rest.
- No chain, not offered. `findChain(mappings, from, to)` returns the shortest chain of at most 8 mappings (`MAX_MAPPING_CHAIN`), `[]` when `from` equals `to`, or null. Cycles are safe. Of two chains of the same length, the first one found breadth-first wins: the one whose first step comes earlier in the list, then, if the first steps are the same, whose second step comes earlier, and so on. `offerableKinds(provides, wants, mappings)` returns one `Offer` (`{ want, from, chain }`) per want that some provided kind reaches, preferring an exact match, then the shortest chain, then `provides` order. A want with no chain is left out, so that pair is never offered.

```ts
import { offerableKinds, parseMapping } from "music-connections";

// A provider sends listens@2 (on /mc/v2); this receiver reads listens@1.
const v2to1 = parseMapping({ from: "listens@2", to: "listens@1", ops: [{ op: "rename", path: "plays", to: "count" }] })!;
offerableKinds(["listens@2"], ["listens@1", "ratings@1"], [v2to1]);
// [{ want: "listens@1", from: "listens@2", chain: [v2to1] }]  (ratings@1 is not offered)
```

### The catalogue

The catalogue lists the standard kinds, the JSON Schema of each version, and the standard mappings between versions. It lives in this repository under `catalogue/`:

- `kinds/<kind>/<n>.schema.json`: the JSON Schema of `kind@n`. The six v1 schemas are generated from the zod schemas (`capabilityJsonSchema`).
- `mappings/*.json`: one standard mapping per file (none yet).
- `releases/<serial>.json`: a bundle `{ "format": "mc-catalogue/1", "serial", "kinds", "mappings" }`, where `kinds` is `{ "<kind>": { "versions": { "<n>": <schema> } } }`. A release never changes; a new one gets the next serial.
- `index.json`: `{ "format", "serial", "bundle": "releases/<serial>.json", "sha256" }`, the newest release and the SHA-256 of its exact bytes.

Reading it:

- `parseCatalogue(raw)` returns `{ catalogue, dropped }`, or null when the bundle breaks a rule: the format (`CATALOGUE_FORMAT`), a positive integer serial, standard kind names only (app kinds live in app manifests), version keys 1 to 9999, object schemas, all six capabilities at version 1, at most 500 mappings (`MAX_CATALOGUE_MAPPINGS`), and no two kept mappings with the same `from` and `to`. One mapping that `parseMapping` refuses (an op from a newer catalogue, say) or that names a kind version the bundle does not define is dropped and counted in `dropped`; the rest of the catalogue still loads.
- `baseCatalogue()` is the catalogue built into this package: serial 0, the six v1 kinds, no mappings.
- `CatalogueIndexSchema` checks an index, and `sha256Hex(text)` digests a string's UTF-8 bytes (Web Crypto). `MAX_CATALOGUE_BYTES` (1 MB) caps a bundle body.

Loading it at run time:

- `loadCatalogue({ fetch, store, indexUrl? })` fetches the index from one fixed URL, `CATALOGUE_INDEX_URL` (`https://raw.githubusercontent.com/xooxoxxo/music-connections/main/catalogue/index.json`), then the bundle it names, resolved next to the index. Both requests refuse redirects, time out after 10 s (`REMOTE_TIMEOUT_MS`) and accept only `200`. The index is capped at 64 KB (`MAX_MANIFEST_BYTES`) and the bundle at `MAX_CATALOGUE_BYTES`. The bundle's bytes must match the index's `sha256`, and its serial must equal the index's.
- A serial never goes backwards. If the index is older than the cached bundle, the cache stays (`"catalogue older than cache"`). If it is the same serial, the cache stays and the bundle is not fetched.
- On success the bundle text is saved to `store` and the result is `{ catalogue, source: "fetched" }`. On any failure the result is the last good bundle from `store` (`source: "cache"`), else `baseCatalogue()` (`source: "base"`), with a fixed `reason`: `"catalogue unreachable"`, `"catalogue index invalid"`, `"catalogue too large"`, `"catalogue digest mismatch"`, `"catalogue invalid"` or `"catalogue older than cache"`. It never throws, so a receiver with no network still works on version 1 of every kind.
- `store` is `{ load(): Promise<string | null>; save(text): Promise<void> }`. `memoryCatalogueStore()` keeps it in memory; keep it in a file or a database row to survive restarts. When to refresh is yours: once a day is plenty.
- The digest proves the bundle is the one the index names and that it arrived whole; it does not prove who wrote it. The safety against a hostile catalogue is that mappings are data, built only from the fixed list of operations above.

```ts
import { loadCatalogue, memoryCatalogueStore, pull, userAgentFor } from "music-connections";
import { pinnedFetch } from "music-connections/node";

const loaded = await loadCatalogue({
  // In Node, pass a fetch built on pinnedFetch so the address rules apply here too.
  fetch: (u, init) => pinnedFetch(String(u), init ?? {}, {
    trustedPublicHosts: ["raw.githubusercontent.com"],
    userAgent: userAgentFor("myapp", "1.0.0"),
  }),
  store: memoryCatalogueStore(),
});
if (loaded.reason) console.warn(loaded.reason); // fixed string, safe to log

await pull({ url, capability: "listens", cursor, apply, mappings: loaded.catalogue.mappings }, deps);
```

Maintainers build a release with `pnpm catalogue <serial>`. It regenerates the v1 kind schemas, writes the bundle and the index, and refuses to change an existing release or to publish a mapping `parseCatalogue` would drop. A test checks that the committed files still match the code.

## 6. This package

```ts
import {
  CAPABILITIES, ManifestSchema, FeedPageSchema, CAPABILITY_DATA, capabilityJsonSchema,
  encodeCursor, decodeCursor, CursorError, buildFeedPage, pageKind, pull, NeedsReapproval, NoMappingChain, runConformance,
  kindRef, parseKindRef, isKindRef, parseMapping, MappingSchema, MAPPING_OPS, UNITS, applyMappings, acceptAppMappings,
  findChain, offerableKinds, CATALOGUE_FORMAT, CATALOGUE_INDEX_URL, CatalogueIndexSchema, parseCatalogue, baseCatalogue,
  loadCatalogue, memoryCatalogueStore, sha256Hex,
} from "music-connections";
```

- `ManifestSchema`, `FeedPageSchema(dataSchema)`, `CAPABILITY_DATA[capability]`: zod (v4 API) schemas.
- `capabilityJsonSchema(capability)`: JSON Schema for `/mc/v1/schema/<capability>.json`.
- `encodeCursor` / `decodeCursor`: cursor codec over `(changed_at, id)`. `decodeCursor` throws `CursorError` on anything malformed, which a server should map to `400`.
- `buildFeedPage(rows, limit, prev?, kind?)`: pass up to `limit + 1` change rows ordered by `(changed_at, id)`; it builds the page, computes `next` and sets `more`. Pass `kind` (a `kind@n` reference) to label the page; any other `kind` throws `TypeError("invalid kind label")`.
- `pageKind(page, capability)`: the `kind@n` a page carries; `<capability>@1` when it has no label, `null` when the label is invalid.
- `kindRef`, `parseKindRef`, `isKindRef` (and `isKindName`, `isAppKind`, `kindOwner`, `isAppId`): build and check `kind@n` references. See section 5, "Kinds and versions".
- `parseMapping`, `MappingSchema`, `MAPPING_OPS`, `UNITS`, `applyMappings`: read and run data-only mappings. `acceptAppMappings(appId, raw)` keeps only what an app may publish for its own kinds. See "Mappings" and "Who converts".
- `findChain`, `offerableKinds` (returns `Offer`s): which provided kind version reaches which wanted one, and through which mappings. See "Who converts".
- `CATALOGUE_FORMAT`, `CatalogueIndexSchema`, `parseCatalogue`, `baseCatalogue`, `sha256Hex`: read and check a catalogue bundle. `loadCatalogue`, `memoryCatalogueStore`, `CATALOGUE_INDEX_URL`: fetch it with a digest check and a last-good cache. See "The catalogue".
- `pull(options, deps)`: consumer loop with paging, one token refresh on `401`, re-snapshot on `410`, `Retry-After` handling, per-item validation and a page cap (`truncated` is set when the cap is hit). `NeedsReapproval` is thrown when the token family is dead.
  - Converting: `want` is the kind version `apply` receives (default `<capability>@1`), `mappings` the mappings it may use (default none), and `dataSchema` the zod schema for `want`'s data (default `CAPABILITY_DATA[capability]`; required when `want` is not `<capability>@1`, otherwise `pull` throws `TypeError` before any request). A `want` that is not a valid `kind@n` reference throws `TypeError("invalid want")`, also before any request. For each page, `pull` reads the label with `pageKind`; an invalid label fails the page with `"invalid kind label"`. It then finds a chain from the label to `want`. With no chain it throws `NoMappingChain` (`from`, `to`, message `"no mapping to the wanted kind"`) before applying that page; earlier pages stay applied, and they are checkpointed only when the caller passes `onPage` (without it, the cursor of the earlier pages is lost with the error, as with any other error `pull` throws).
  - Each upsert's data is mapped first, then checked against `dataSchema`, and `apply` receives the schema's output, so unknown fields are dropped. An item the mapping refuses or the schema rejects is skipped (`skipped`); the pull goes on. A delete passes through with `data: null`. `converted` counts the applied upserts that went through a non-empty chain.

### Protocol rules

The rules both sides of a link enforce, as small pure functions, so every service applies the same ones:

- Scopes: `providerScopes(provides)` lists what a provider offers. `parseScopeRequest(scope, offered)` checks an authorize request: only offered scopes and `offline_access`, no scope twice, `offline_access` only alongside a capability scope, `openid` refused. On the client side, `linkScopes(remote, consumes)`, `pullableCapabilities` and `availableUngranted`.
- Hosts: `isAllowedRedirect(uri, trustedHosts)` (http(s) on a private, CGNAT or loopback host, or https on a trusted host; canonical form only), `isAllowedRegistration(redirectUris, trustedHosts)` (exactly one allowed redirect URI), `isAllowedRemote(uri, trustedHosts)` (also a DNS name, checked on what it resolves to) and `parseTrustedHosts(setting)`.
- Resolved addresses: `classifyAddress(ip)` (`blocked`, `loopback`, `private` or `public`), `addressAllowed(host, ip, trustedName)` and `checkResolvedAddresses(url, addresses, trustedHosts)`, over addresses the caller already resolved.
- Same origin: `remoteOrigin(input, trustedHosts)`, `pinToOrigin(url, origin, trustedHosts)`, `endpointsOf(manifest, origin, trustedHosts)` (every endpoint a manifest names must sit on its origin) and `revokeUrlFor(tokenUrl, origin, trustedHosts)`.
- Feeds: `parseSince(since, { id, purgedThrough })` (400 for a malformed cursor, 410 for a cursor at or before `purgedThrough`, the newest purged tombstone) and `feedLimit(limit)`. `tombstoneDays` and `now` are still accepted but ignored.
- Input shapes: `bearerToken(header)`, `isPkceChallenge`, `isPkceVerifier`, `isLookupLength`, and the limits as named constants (`MAX_TOKEN_LENGTH`, `MAX_CURSOR_LENGTH`, `MAX_FEED_LIMIT`, `MAX_MANIFEST_BYTES`, `TOMBSTONE_DAYS` (the least days a tombstone is kept) and the rest).
- `readCapped(response, maxBytes)` reads a body with a byte cap. Every rule throws `LinkError`, whose message is a fixed string safe to log.

### Node: the pinned transport

```ts
import { pinnedFetch, resolveTarget, nodeTransport } from "music-connections/node";

const res = await pinnedFetch(url, { headers: { accept: "application/json" } }, {
  trustedPublicHosts: parseTrustedHosts(process.env.MC_TRUSTED_PUBLIC_HOSTS),
  userAgent: userAgentFor("example-service", "1.0.0"),
});
```

`pinnedFetch` checks the URL against `isAllowedRemote`, resolves the host once, checks every address, then connects to that exact address on a fresh socket (Host header and TLS server name unchanged), so DNS rebinding cannot swap the target after the check. A 3xx answer is refused, and every request has a timeout. Pass `resolver` and `transport` to test without a network.

### Run the conformance suite

`runConformance` checks a running server against the rules above: the manifest parses; each provided feed answers `401` without a token and a valid page with one; an invalid `since` cursor gets `400`; a page labels itself `<capability>@1` or not at all; following `next` (500 items per page) advances and terminates; the page walk stops after 50 pages and reports a note rather than a failure if data is still advancing; and the schema endpoint returns HTTP 200 with a JSON Schema object.

```ts
import { runConformance } from "music-connections";

const { ok, failures, notes } = await runConformance({
  baseUrl: "https://music.example",
  token: process.env.MC_TEST_TOKEN!, // an access token with read scopes for every provided capability
});
if (notes.length) console.warn(notes.join("\n"));
if (!ok) {
  console.error(failures.join("\n"));
  process.exit(1);
}
```

Pass `fetch` to run against an in-process app without a network, which is how a service can run the suite in its own CI.

## License

MIT
