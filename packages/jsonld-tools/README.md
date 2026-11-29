# `jsonldjs`

<p align="center">
  <img src="https://raw.githubusercontent.com/constructive-io/constructive/refs/heads/main/assets/outline-logo.svg" height="250">
  <br />
  JSON-LD Tooling
  <br />
  <a href="https://github.com/constructive-io/dev-utils/actions/workflows/ci.yml">
    <img height="20" src="https://github.com/constructive-io/dev-utils/actions/workflows/ci.yml/badge.svg" />
  </a>
  <a href="https://github.com/constructive-io/dev-utils/blob/main/LICENSE">
    <img height="20" src="https://img.shields.io/badge/license-MIT-blue.svg"/>
  </a>
  <a href="https://www.npmjs.com/package/jsonldjs">
    <img height="20" src="https://img.shields.io/npm/v/jsonldjs.svg"/>
  </a>
</p>

A powerful, generic JSON-LD builder with comprehensive entity and property filtering capabilities. Provides immutable configuration building and lazy graph processing with a fluent interface.

## Installation

```bash
# Using pnpm (recommended)
pnpm add jsonldjs

# Using npm
npm install jsonldjs

# Using yarn
yarn add jsonldjs
```

## Features

- **Configuration-First Design**: Separate immutable configuration from graph processing for maximum flexibility
- **Fluent Interface**: Chainable methods for building complex filtering logic
- **Property-Level Filtering**: Filter properties by entity IDs or types
- **Subgraph Extraction**: Extract connected subgraphs with reference following
- **Runtime Overrides**: Apply configuration and then override at runtime
- **Type Safety**: Full TypeScript support with proper type inference
- **Extensibility**: Custom pipes and transformation functions

## Quick Start

### Basic Usage

```typescript
import { createJsonLdBuilder } from 'jsonldjs';
import { jsonldGraph } from '@/data/jsonld';

// Simple filtering
const result = createJsonLdBuilder()
  .baseGraph(jsonldGraph)
  .includeTypes(['Organization', 'Person'])
  .excludeTypes(['ImageObject'])
  .maxEntities(10)
  .build({
    prettyPrint: true,
    withScriptTag: true,
    scriptId: 'json-ld',
  });
```

### Configuration-First Approach

```typescript
import { createJsonLdBuilder, createJsonLdConfig } from 'jsonldjs';

// Create reusable configurations
const globalConfig = createJsonLdConfig()
  .baseGraph(jsonldGraph)
  .includeIds(['org:hyperweb', 'website:hyperweb.io'])
  .filterPropertiesByIds(['org:hyperweb'], { exclude: ['subjectOf'] });

// Extend configurations immutably
const homeConfig = globalConfig.excludeTypes(['ImageObject']);
const blogConfig = globalConfig.includeTypes(['Article']);

// Use configurations
const result = createJsonLdBuilder()
  .mergeConfig(homeConfig.getConfig())
  .excludeIds(['runtime:override']) // Runtime overrides
  .build({ prettyPrint: true });
```

## Configuration Merging Behavior

### Default Merging

All configuration methods **merge by default** instead of replacing. This provides predictable behavior across all methods:

```typescript
const config = createJsonLdConfig()
  .includeIds(['a', 'b'])
  .includeIds(['c', 'd']) // Result: ['a', 'b', 'c', 'd']
  .includeTypes(['Person'])
  .includeTypes(['Organization']); // Result: ['Person', 'Organization']
```

### Clear Methods

When you need to replace instead of merge, use the clear methods:

```typescript
const config = createJsonLdConfig()
  .includeIds(['old1', 'old2'])
  .clearIds() // Clear both includeIds and excludeIds
  .includeIds(['new1', 'new2']); // Result: ['new1', 'new2']
```

#### Available Clear Methods

- `clearIds()` - Clears both `includeIds` and `excludeIds`
- `clearTypes()` - Clears both `includeTypes` and `excludeTypes`
- `clearPropertyRequirements()` - Clears both `requiredProperties` and `excludeEntitiesWithProperties`
- `clearPropertyFilters()` - Clears both `propertyFiltersByIds` and `propertyFiltersByTypes`
- `clearSubgraph()` - Clears `subgraphRoots`
- `clearAll()` - Clears entire configuration (except `baseGraph`)

## API Reference

### Factory Functions

#### `createJsonLdConfig()`

Creates a new immutable configuration builder.

```typescript
const config = createJsonLdConfig()
  .baseGraph(graph)
  .includeIds(['org:hyperweb'])
  .excludeTypes(['ImageObject']);
```

#### `createJsonLdBuilder()`

Creates a new immutable builder that extends the configuration builder with lazy graph processing capabilities. Each chained method returns a new builder instance; processing runs when `getCurrentGraph()` or `build()` is called.

```typescript
const builder = createJsonLdBuilder()
  .baseGraph(graph)
  .mergeConfig(config.getConfig());
```

### Configuration Methods

All methods are inherited by the builder from the configuration builder:

#### Entity Filtering

- `.includeIds(ids: string[])` - Include entities with these IDs (merges with existing)
- `.excludeIds(ids: string[])` - Exclude entities with these IDs (merges with existing)
- `.includeTypes(types: string[])` - Include these entity types (merges with existing)
- `.excludeTypes(types: string[])` - Exclude these entity types (merges with existing)
- `.customFilter(fn: JsonLdFilter)` - Apply custom filter function (replaces previous)
- `.maxEntities(max: number)` - Limit maximum number of entities (replaces previous; must be `>= 1`)
- `.requiredProperties(props: string[])` - Include entities with these properties (merges with existing)
- `.excludeEntitiesWithProperties(props: string[])` - Exclude entities with these properties (merges with existing)

#### Clear Methods

- `.clearIds()` - Clear both includeIds and excludeIds
- `.clearTypes()` - Clear both includeTypes and excludeTypes
- `.clearPropertyRequirements()` - Clear both requiredProperties and excludeEntitiesWithProperties
- `.clearPropertyFilters()` - Clear both propertyFiltersByIds and propertyFiltersByTypes
- `.clearSubgraph()` - Clear subgraphRoots
- `.clearAll()` - Clear entire configuration (except baseGraph)

#### Configuration Merging

- `.mergeConfig(config: JsonLdConfig)` - Merge with another complete configuration
- `.mergeFilters(filters: JsonLdFilterOptions)` - Merge only the filters part of another configuration

**Available in both config builder and main builder** - These methods work the same way in both classes.

```typescript
// Config builder usage
const baseConfig = createJsonLdConfig().includeTypes(['Person']);
const otherConfig = createJsonLdConfig()
  .includeTypes(['Organization'])
  .excludeIds(['test'])
  .getConfig();
const merged = baseConfig.mergeConfig(otherConfig);
// Result: includeTypes: ['Person', 'Organization'], excludeIds: ['test']

// Main builder usage (graph is processed lazily on build() or getCurrentGraph())
const result = createJsonLdBuilder()
  .baseGraph(graph)
  .includeTypes(['Person'])
  .mergeConfig(otherConfig)
  .build({ prettyPrint: true });

// Merge only filters
const baseConfig = createJsonLdConfig().includeTypes(['Person']).addEntities([entity]);
const otherFilters = { includeTypes: ['Organization'], maxEntities: 10 };
const merged = baseConfig.mergeFilters(otherFilters);
// Result: includeTypes: ['Person', 'Organization'], maxEntities: 10, additionalEntities preserved
```

#### Property Filtering

- `.filterPropertiesByIds(entityIds, rule)` - Filter properties for specific entity IDs
- `.filterPropertiesByTypes(entityTypes, rule)` - Filter properties for specific entity types

`@id` is always preserved. When multiple rules match an entity, `exclude` lists accumulate and take precedence over `include`, while the last matching `include` rule wins.

```typescript
// Filter properties by entity ID
.filterPropertiesByIds(['org:hyperweb'], {
  exclude: ['subjectOf', 'member']
})

// Filter properties by entity type
.filterPropertiesByTypes(['Article'], {
  include: ['headline', 'author', 'datePublished']
})
```

#### Graph Operations

- `.baseGraph(graph: JsonLdGraph)` - Set the base graph to process
- `.subgraph(rootIds: string[])` - Extract subgraph starting from these root IDs (merges with existing)
- `.populateEntities(entityIds: string[], populateConfig: PopulateConfig)` - Populate properties on matching entities with entity arrays (merges by entity ID)
- `.addEntities(entities: JsonLdEntity[])` - Add additional entities (appended after filtering)
- `.pipe(fn: PipeFunction)` - Add custom transformation function
- `.getConfig()` - Return a shallow copy of the current `JsonLdConfig`

```typescript
// Populate properties on specific entities
const result = createJsonLdBuilder()
  .baseGraph(graph)
  .populateEntities(['org:hyperweb'], {
    'org:hyperweb': [
      {
        property: 'employees',
        entities: [
          { '@id': 'person:alice', '@type': 'Person', name: 'Alice' },
        ],
      },
    ],
  })
  .build();
```

#### Builder-Only Methods

- `.getCurrentGraph()` - Get the current graph state
- `.build(options?: BuildOptions)` - Build the final JSON-LD output

### Build Options

```typescript
interface BuildOptions {
  prettyPrint?: boolean; // Pretty-print JSON output (default: true)
  contextUrl?: string; // Custom context URL (default: 'https://schema.org')
  withScriptTag?: boolean; // Wrap in script tag (default: false)
  scriptId?: string; // Script tag ID
}
```

## Advanced Usage

### Layered Filtering

The builder applies filtering in two sequential layers (see [Options Processing Order](#options-processing-order) for full details):

1. **Subgraph Layer**: When `subgraph()` is set, connected entities are extracted from those roots with property filters applied during traversal (so excluded properties are not traversed).
2. **Filter Layer**: If property filters were not already applied in Layer 1, they run first; then entity-level filters (`includeTypes`, `excludeTypes`, `includeIds`, `excludeIds`, `requiredProperties`, `excludeEntitiesWithProperties`, `customFilter`, `maxEntities`) run in order.

```typescript
// Subgraph extraction + entity filtering combined
const result = createJsonLdBuilder()
  .baseGraph(graph)
  .subgraph(['org:hyperweb'])
  .filterPropertiesByIds(['org:hyperweb'], { exclude: ['subjectOf'] })
  .excludeTypes(['ImageObject'])
  .build();

// Direct entity filtering (no subgraph extraction)
const result = createJsonLdBuilder()
  .baseGraph(graph)
  .includeIds(['org:hyperweb', 'person:john'])
  .excludeTypes(['ImageObject'])
  .build();
```

### Custom Transformations

```typescript
const result = createJsonLdBuilder()
  .baseGraph(graph)
  .includeTypes(['Person'])
  .pipe((graph) =>
    graph.map((entity) => ({
      ...entity,
      processed: true,
    }))
  )
  .pipe((graph) => graph.filter((entity) => entity.name))
  .build();
```

### Configuration Reuse

```typescript
// Base configuration
const baseConfig = createJsonLdConfig()
  .baseGraph(jsonldGraph)
  .filterPropertiesByIds(['org:hyperweb'], { exclude: ['subjectOf'] });

// Page-specific configurations
const homeConfig = baseConfig.excludeTypes(['ImageObject']);
const blogConfig = baseConfig.includeTypes(['Article']);
const personConfig = baseConfig.includeTypes(['Person', 'Organization']);

// Use with different base graphs
const articlesConfig = baseConfig.baseGraph(articlesGraph);
```

## Options Processing Order

The JSON-LD builder processes options in a specific order defined by the `processGraph` method. Understanding this order is crucial for predicting the final output when multiple filtering options are applied.

### Processing Layers

The builder processes options in the following sequential layers:

#### 1. **Configuration Validation**

- Validates that a base graph is provided
- Checks for critical configuration errors that would break processing
- Throws errors if validation fails

#### 2. **Subgraph Extraction** (Layer 1)

- **Condition**: Only when `subgraphRoots` are configured via `.subgraph(rootIds)`
- **Process**: Extracts connected subgraphs starting from root entities
- **Property Filtering**: Applied **during** subgraph traversal for optimal performance
- **Result**: Property filters are marked as applied to avoid duplicate processing

```typescript
// Example: Subgraph extraction with property filtering
const result = createJsonLdBuilder()
  .baseGraph(graph)
  .subgraph(['org:hyperweb']) // Layer 1: Extract subgraph
  .filterPropertiesByIds(['org:hyperweb'], { exclude: ['subjectOf'] }) // Applied during traversal
  .build();
```

#### 3. **Entity and Property Filtering** (Layer 2)

- **Condition**: When entity filters are configured (includeIds, excludeIds, includeTypes, etc.)
- **Sub-step 3a - Property Filtering**: Applied first if not already done in Layer 1
  - Filters properties based on entity IDs or types
  - Uses `filterGraphProperties()` function
- **Sub-step 3b - Entity Filtering**: Applied after property filtering
  - Filters entire entities based on ID, type, and other criteria
  - Uses `filterJsonLdGraph()` function

```typescript
// Example: Property filtering followed by entity filtering
const result = createJsonLdBuilder()
  .baseGraph(graph)
  .filterPropertiesByTypes(['Article'], { include: ['headline', 'author'] }) // 3a: Property filtering
  .includeTypes(['Article', 'Person']) // 3b: Entity filtering
  .excludeIds(['unwanted:id']) // 3b: Additional entity filtering
  .build();
```

#### 4. **Entity Population**

- **Condition**: When `populateConfig` is set
- **Process**: Applies population rules to add related entities
- **Function**: Uses `applyPopulateConfig()`

#### 5. **Additional Entities**

- **Condition**: When additional entities are specified via `.addEntities()`
- **Process**: Appends additional entities to the graph
- **Note**: These entities bypass all previous filtering

#### 6. **Custom Transformation Pipes**

- **Condition**: When custom pipes are added via `.pipe(fn)`
- **Process**: Applies custom transformation functions in the order they were added
- **Note**: This is the final processing step before output

```typescript
// Example: Custom pipes applied last
const result = createJsonLdBuilder()
  .baseGraph(graph)
  .includeTypes(['Person'])
  .pipe((graph) => graph.map((entity) => ({ ...entity, processed: true }))) // Applied last
  .pipe((graph) => graph.filter((entity) => entity.name)) // Applied after previous pipe
  .build();
```

### Key Processing Rules

1. **Property Filters Before Entity Filters**: Property filtering always happens before entity filtering (except in subgraph mode where they're combined)

2. **Subgraph Mode Optimization**: When using subgraphs, property filtering is applied during traversal for better performance

3. **Single Property Filter Application**: Property filters are only applied once to avoid duplicate processing

4. **Additive Additional Entities**: Entities added via `.addEntities()` are appended after all filtering

5. **Sequential Pipe Execution**: Custom pipes are executed in the order they were added

## Graph Utility Functions

In addition to the fluent builder, `jsonldjs` exports standalone functions for querying, traversing, filtering, and validating `JsonLdGraph` arrays (`JsonLdEntity[]`, where each entity has `'@id': string` and optional `'@type': string | string[]`).

Reference traversal detects both object references (`{ '@id': 'org:hyperweb' }`) and compact URI strings (`'org:hyperweb'`), while ignoring `http://` and `https://` URLs.

### Lookup

- `findEntity(graph, id)` - Find a single entity by `@id` (`JsonLdEntity | undefined`)
- `findEntities(graph, ids)` - Find multiple entities matching an array of `@id` values
- `findEntitiesByType(graph, type)` - Find entities whose `@type` (string or array) includes `type`
- `findReferencingEntities(graph, targetId, propertyFilters?)` - Find entities that reference `targetId`

### Subgraph & Reference Traversal

- `extractReferences(entity)` - Return a `Set<string>` of all `@id` references found in an entity's properties
- `extractSubgraph(graph, id, propertyFilters?)` - Recursively extract an entity and all referenced entities (handles cycles)
- `extractSubgraphs(graph, ids, propertyFilters?)` - Extract and deduplicate subgraphs for multiple root IDs
- `extractSubgraphWithDepth(graph, id, maxDepth, propertyFilters?)` - Extract a subgraph up to `maxDepth` hops (`maxDepth < 1` returns `[]`)
- `inlineReferences(entities, rootId?)` - Recursively replace `{ '@id': '...' }` references with full entities (breaks cycles by keeping `{ '@id': id }`); returns a single entity when `rootId` is given, or the full graph array otherwise

### Filtering

- `filterJsonLdGraph(graph, options)` - Apply `JsonLdFilterOptions` to a graph directly
- `filterEntityProperties(entity, config)` - Apply `PropertyFilterConfig` rules to a single entity
- `filterGraphProperties(graph, config)` - Apply `PropertyFilterConfig` rules to every entity in a graph

### Validation & Analysis

- `findMissingReferences(graph)` - Return sorted `@id` references that have no matching entity in the graph
- `findNestedEntities(graph)` - Find inline nested entity objects (objects with properties beyond `@id`) as normalization candidates
- `findOrphans(graph)` - Return sorted `@id` values of entities never referenced by any entity in the graph

```typescript
import {
  extractSubgraph,
  findMissingReferences,
  findOrphans,
  inlineReferences,
} from 'jsonldjs';

const missing = findMissingReferences(graph);
const orphans = findOrphans(graph);

const subgraph = extractSubgraph(graph, 'event:cosmoverse-2024');
const expanded = inlineReferences(subgraph, 'event:cosmoverse-2024');
```

### Exported Types

`JsonLdEntity`, `JsonLdGraph`, `BuildOptions`, `JsonLdConfig`, `JsonLdFilterOptions`, `PopulateConfig`, plus classes `JsonLdBuilder` and `JsonLdConfigBuilder`.

## Performance Considerations

- **Immutable Configurations**: Each configuration method returns a new object, enabling safe reuse
- **Lazy Evaluation**: Graph processing only occurs when `build()` or `getCurrentGraph()` is called
- **Efficient Filtering**: Uses optimized filtering paths based on configuration type
- **Memory Management**: Avoids unnecessary intermediate copies of large graphs