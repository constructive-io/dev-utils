---
name: jsonldjs
description: Build, filter, extract subgraphs, inline references, and validate Schema.org JSON-LD graphs with the jsonldjs package (packages/jsonld-tools). Use when authoring or querying JSON-LD graphs, emitting <script type="application/ld+json"> tags, or debugging JSON-LD references.
---

# jsonldjs

Build and query JSON-LD `@graph` arrays (`JsonLdEntity[]`, each with `'@id': string` and optional `'@type': string | string[]`) without external dependencies or JSON-LD context expansion.

## Builder and reusable configs

Use `createJsonLdConfig()` for reusable, composable presets and `createJsonLdBuilder()` to process a graph and emit JSON-LD:

```typescript
import { createJsonLdBuilder, createJsonLdConfig } from 'jsonldjs';

const baseConfig = createJsonLdConfig()
  .baseGraph(graph)
  .filterPropertiesByIds(['org:hyperweb'], { exclude: ['subjectOf'] });

const html = createJsonLdBuilder()
  .mergeConfig(baseConfig.getConfig())
  .subgraph(['org:hyperweb'])
  .excludeTypes(['ImageObject'])
  .build({ prettyPrint: true, withScriptTag: true, scriptId: 'json-ld' });
```

Key rules:

- Both `JsonLdConfigBuilder` and `JsonLdBuilder` are **immutable**: every fluent method returns a new instance. Always assign or chain the return value.
- `mergeConfig()` takes a `JsonLdConfig` object, not a builder — call `.getConfig()` on a `JsonLdConfigBuilder` before passing it.
- Graph processing is lazy and runs on `getCurrentGraph()` or `build(options)`. `build()` defaults to `{ prettyPrint: true, contextUrl: 'https://schema.org', withScriptTag: false }`.
- Array-based methods (`includeIds`, `excludeIds`, `includeTypes`, `excludeTypes`, `requiredProperties`, `excludeEntitiesWithProperties`, `subgraph`, `filterPropertiesByIds`, `filterPropertiesByTypes`, `addEntities`, `pipe`) **merge** with previous values. `customFilter()` and `maxEntities()` (must be `>= 1`) **replace** previous values. Use `clearIds()`, `clearTypes()`, `clearPropertyRequirements()`, `clearPropertyFilters()`, `clearSubgraph()`, or `clearAll()` (preserves `baseGraph`) to reset.

## Processing order

`processGraph()` runs in a fixed sequence:

1. **Validate** `baseGraph` is present and `maxEntities >= 1`.
2. **Subgraph extraction** (if `subgraph()` is set): `extractSubgraphs()` traverses from roots with property filters applied during traversal, so excluded properties are not followed.
3. **Property + entity filtering** (if any filters are set): property filters run first (skipped if already applied in step 2), then `filterJsonLdGraph()` runs `includeTypes` -> `excludeTypes` -> `includeIds` -> `excludeIds` -> `requiredProperties` -> `excludeEntitiesWithProperties` -> `customFilter` -> `maxEntities`.
4. **Entity population** (`populateEntities(entityIds, populateConfig)`): copies only entries whose key is in `entityIds` and sets `entity[rule.property] = rule.entities` on matching entities.
5. **Additional entities** (`addEntities()`): appended after filtering, bypassing all filters.
6. **Custom pipes** (`pipe(fn)`): executed in registration order.

Property filter rules always preserve `@id`. When multiple rules match an entity, `exclude` accumulates and overrides `include`, while the last matching `include` wins.

## Standalone graph utilities

All utilities operate directly on `JsonLdGraph` arrays. Reference detection recognizes `{ '@id': '...' }` objects and compact URI strings (`prefix:suffix`, no spaces) while ignoring `http://` and `https://` URLs.

- **Lookup**: `findEntity(graph, id)`, `findEntities(graph, ids)`, `findEntitiesByType(graph, type)`, `findReferencingEntities(graph, targetId, propertyFilters?)`
- **Traversal & inlining**: `extractReferences(entity)`, `extractSubgraph(graph, id, propertyFilters?)`, `extractSubgraphs(graph, ids, propertyFilters?)`, `extractSubgraphWithDepth(graph, id, maxDepth, propertyFilters?)`, `inlineReferences(entities, rootId?)` (breaks cycles with `{ '@id': id }`)
- **Filtering**: `filterJsonLdGraph(graph, options)`, `filterEntityProperties(entity, config)`, `filterGraphProperties(graph, config)`
- **Validation**: `findMissingReferences(graph)`, `findNestedEntities(graph)`, `findOrphans(graph)`

See the [package reference](../../../packages/jsonld-tools/README.md).
