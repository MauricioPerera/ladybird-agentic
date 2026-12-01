# Ladybird Artifact Bus client

Unkernel exchanges artifacts with Ladybird over authenticated loopback HTTP. The client forwards the configured MCP session header when present.

An artifact download must return the requested `X-Ladybird-Artifact-Id`, a matching `X-Ladybird-Artifact-Sha256`, and an explicit `true` or `false` value for `X-Ladybird-Artifact-Sensitive`. The client accepts up to 8 MiB per mounted artifact. Unkernel manages its guest filesystem layout, quotas, and execution lifecycle.

Sandbox outputs are published as `sandbox_output` with a nonempty body up to 3 MiB. The Unkernel and Win32 adapters set `X-Ladybird-Artifact-Runtime` to `unkernel` and `berrry-wine`, respectively. Ladybird includes the publisher-declared runtime in artifact JSON as `sandbox_runtime` and returns the same HTTP header on download. Publications from older clients that omit the header have an empty `source_url` and omit `sandbox_runtime`.

Each run returns a `sandbox_run_id`. The adapter records the files made available to that run, including previously mounted files. Each input record contains a SHA-256 and either its Ladybird `artifact_id` or its guest `inline_path`. The inventory describes availability. Guest reads, host-directory mounts and preprovisioned disk images are outside this inventory.

Publishable output versions are identified by their path and content hash. A run records new files and changed content. Re-exporting identical bytes at the same path preserves the original run. Publishing requires bytes that still match a recorded version. Reset clears the adapter’s local records.

The adapter sends a base64-encoded UTF-8 JSON object on `X-Ladybird-Artifact-Lineage`. It contains `run_id` and `inputs` and is limited to 12 KiB after encoding. Ladybird returns the same object as `sandbox_lineage` in artifact JSON and sends the lineage header when downloading the artifact. The artifact retains the declaration even if the adapter resets or the original inputs are evicted from the bus. Publications from older clients may omit the lineage header.
