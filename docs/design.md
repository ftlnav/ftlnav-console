# Console design overview

React and TypeScript. The planned Console manages locally installed Hub and Outpost instances through their authorized APIs. A later design phase will evaluate reuse of the public Dashboard Collections design system.

## Responsibilities

- Coordinate authorized management of Hub and Outpost services installed on the local host.
- Read and change service state exclusively through authorized service APIs. Each service owns all database access.
- Keep installation and operation of Hub and Outpost independent of Console.

## Development entry point

Start with the management tasks and API boundaries. Evaluate the public Dashboard Collections design system and its license before adopting assets or components.

[Public architecture draft](https://github.com/ftlnav/ftlnav-spec/blob/main/docs/architecture.md).
