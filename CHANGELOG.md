# Changelog

## 0.4.0

Kinds, versions and mappings: a receiver can read a newer kind version than the one it was built for, by converting it with data-only mappings from a published catalogue.

### Added

- `kinds`: kind names and `kind@n` references (`KindRef`), with `kindRef`, `parseKindRef`, `isKindRef`, `isKindName`, `isAppKind`, `kindOwner` and `isAppId`. An app may define its own kinds, named `<app-id>.<name>`.
- Feed page label: `FeedPageSchema` accepts an optional `kind` (`<kind>@<n>`), `buildFeedPage(rows, limit, prev?, kind?)` sets it, and `pageKind(page, capability)` reads it (`<capability>@1` when there is no label, null when it is invalid).
- `mapping`: the data-only mapping format (`Mapping`, `MappingOp`, `MappingSchema`, `parseMapping`), its six operations (`MAPPING_OPS`: `rename`, `move`, `drop`, `default`, `map_values`, `convert_unit`) and units (`UNITS`, `Unit`, `JsonScalar`), `applyMappings` (`ApplyResult`, never throws), and `acceptAppMappings(appId, raw)`, which keeps only the mappings an app may publish for its own kinds.
- `chain`: `findChain(mappings, from, to)` (shortest chain of at most 8 mappings) and `offerableKinds(provides, wants, mappings)`, which returns one `Offer` per want that some provided kind reaches.
- The catalogue: `catalogue/` in this repository, release serial 1 with the JSON Schemas of the six v1 kinds and no mappings yet, built by `pnpm catalogue <serial>`. In the package: `CATALOGUE_FORMAT`, `Catalogue`, `CatalogueIndexSchema` (`CatalogueIndex`), `parseCatalogue`, `baseCatalogue`, `loadCatalogue` (`CatalogueLoad`, `CatalogueFailure`), `CatalogueStore`, `memoryCatalogueStore`, `sha256Hex` and `CATALOGUE_INDEX_URL`. `loadCatalogue` never throws: on any failure it falls back to the last good bundle in the store, then to `baseCatalogue()`.
- `pull` options `want` (the kind version `apply` receives, default `<capability>@1`), `mappings` (default none) and `dataSchema` (required when `want` is not `<capability>@1`); `PullResult.converted`, the applied upserts that went through a non-empty chain; and `NoMappingChain`, thrown when a page's kind has no chain to `want`.
- `limits`: `MAX_KIND_VERSION`, `MAX_KIND_REF_LENGTH`, `MAX_MAPPING_OPS`, `MAX_PATH_DEPTH`, `MAX_MAP_TABLE_ENTRIES`, `MAX_DEFAULT_VALUE_BYTES`, `MAX_MAPPING_CHAIN`, `MAX_CATALOGUE_BYTES` and `MAX_CATALOGUE_MAPPINGS`.

### Changed

- `pull` reads each page's `kind` label, also for callers that pass none of the new options. A page with an invalid label fails with `"invalid kind label"`. A page whose label has no chain to `<capability>@1` stops the pull with `NoMappingChain` before any of its items are applied; earlier pages stay applied, and are checkpointed only through `onPage` when the caller passes it. An older version ignored the label, read the page as version 1 and skipped the items that failed, so its cursor moved past them.
- `FeedPageSchema` now types the optional `kind` field. Code that uses `FeedPageSchema` directly gets a schema failure for a page whose `kind` is not a string (or is longer than 140 characters); 0.3.0 accepted such a page.
- `PullResult` has a new required field, `converted`. Code that only reads a `PullResult` is unaffected; code that builds one (a test double, a wrapper) must add it to type-check.
- `runConformance` checks the page label. On `/mc/v1` a page carries no label or exactly `<capability>@1`: any other valid label fails with `<capability>: label other than <capability>@1 on /mc/v1`, and an invalid one with `<capability>: invalid kind label`.
- The protocol now says that on `/mc/v1` a provider sends only version 1 of each kind. Versions above 1 need `/mc/v2`, which is still to come.

### Security

- The catalogue bundle must match the SHA-256 in its index, and its serial never goes backwards. The digest proves integrity (the bundle is the one the index names and arrived whole), not authorship. Signing releases is a future item; until then the protection against a hostile catalogue is that mappings are data, limited to the six fixed operations.

## 0.3.0

### Fixed

- `parseSince` no longer answers `410` for a cursor only because it is older than 90 days. A feed that had not changed for 90 days answered `410` on every pull, and a re-read of more than one page made `pull()` throw "410 on snapshot", so the consumer's copy stopped updating.

### Changed

- `parseSince` takes `purgedThrough` (epoch milliseconds or an ISO 8601 UTC time): the newest `changed_at` of any tombstone the provider has purged for that person and feed. A cursor at or before it gets `410`. Without it, no cursor gets `410`.
- `tombstoneDays` and `now` on `parseSince` are deprecated and ignored. They are still accepted, so existing callers type-check.
- The feed contract now says how to purge tombstones: keep them at least 90 days, purge one only when no live row of the same person and feed is at or before it, and record the newest purged time.

## 0.2.2

### Security

- Cloud metadata addresses that sat inside allowed ranges are now always blocked, for any host form: AWS IPv6 `fd00:ec2::254` (inside unique-local `fc00::/7`) and Alibaba `100.100.100.200` (inside CGNAT `100.64.0.0/10`), plus Azure WireServer `168.63.129.16` and Oracle `192.0.0.192`, including their IPv4-mapped and NAT64 forms.

## 0.2.1

### Fixed

- Installs as a git dependency under pnpm 9: `pnpm-workspace.yaml` now names the package itself (`packages: ["."]`), which pnpm 9 requires before it runs `prepare`.

## 0.2.0 (2026-10-16)

The protocol rules that each service had copied now live here, as small pure functions with tests.

### Added

- `scopes`: `providerScopes`, `parseScopeRequest` (offered scopes only, no repeats, `offline_access` only alongside a capability scope, `openid` refused), and the client-side `linkScopes`, `sharedCapabilities`, `pullableCapabilities`, `availableUngranted`, `capabilityScopes`.
- `hosts`: `isAllowedRedirect`, `isAllowedRegistration` (exactly one redirect URI), `isAllowedRemote`, `isPrivateHost`, `parseTrustedHosts`, `canonicalHttpUrl`.
- `address`: `classifyAddress`, `addressAllowed`, `checkResolvedAddresses`, `isLiteralLoopback`, `isTrustedName`, and a pure IP parser (`ipVersion`, `v4Bytes`, `v6Groups`).
- `origin`: `remoteOrigin`, `pinToOrigin`, `endpointsOf`, `revokeUrlFor`, `manifestUrl`, `MANIFEST_PATH`.
- `cursor`: `parseSince` (400 or 410) and `feedLimit`; `CURSOR_ID_BIGINT`, `CURSOR_ID_UUID`.
- `oauth`: `bearerToken`, `isPkceChallenge`, `isPkceVerifier`, `isLookupLength`.
- `limits`: named constants for token, client, state, cursor, URL, body-size and timeout limits.
- `LinkError` and `networkReason` (log-safe failure reasons), `readCapped`, `PROTOCOL`, `userAgentFor`.
- `music-connections/node`: `pinnedFetch`, `resolveTarget`, `nodeTransport`, `pinnedLookup`, `systemResolver`.

### Changed
- `pull()` never follows a redirect: it passes `redirect: "error"` to fetch and refuses any 3xx a custom fetch hands back, so a remote can't bounce the bearer token or the request to another host.

- The package builds to `dist` (`tsc -b`, also on `prepare`); `exports` give types and code from `dist`, and only `dist` is published.
- Dependency ranges accept zod 3.25+ or 4, TypeScript 5.9 or 7, and vitest 2 or 5.
- `MAX_FEED_PAGE_BYTES` moved to `limits` (still exported from the package root).
- `isAllowedRedirect` refuses IPv6 literals, `[::1]` included: `localhost` is the loopback name.
- A repeated value inside the `scope` string is now refused with `invalid_scope`; it used to be dropped silently.
- `[::1]` is refused as a redirect URI or remote; `localhost` still works.

## 0.1.0

- Capabilities, scopes and v1 schemas; cursor codec and feed page builder; pull client; conformance suite.
