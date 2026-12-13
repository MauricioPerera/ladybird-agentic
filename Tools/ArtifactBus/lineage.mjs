import { randomUUID } from "node:crypto";
import { artifactSha256, MAX_PUBLISH_BYTES } from "./client.mjs";

export function beginArtifactRun(mountedArtifacts, inlineFiles) {
    return {
        run_id: randomUUID(),
        inputs: [
            ...Array.from(mountedArtifacts.values(), ({ id, sha256 }) => ({ artifact_id: id, sha256 })),
            ...Array.from(inlineFiles, ([inline_path, sha256]) => ({ inline_path, sha256 })),
        ],
    };
}

export function snapshotOutputs(files, readFile) {
    const snapshot = new Map();
    for (const { path, size } of files) {
        if (size <= MAX_PUBLISH_BYTES) {
            snapshot.set(path, artifactSha256(readFile(path)));
        }
    }
    return snapshot;
}

export class OutputLineage {
    #outputs = new Map();

    record(run, before, after) {
        const outputs = new Map();
        for (const [path, sha256] of after) {
            const previous = this.#outputs.get(path);
            // An exporter can rewrite a retained file without changing its contents.
            if (before.get(path) !== sha256) {
                outputs.set(path, { sha256, run });
            } else if (previous?.sha256 === sha256) {
                outputs.set(path, previous);
            }
        }
        this.#outputs = outputs;
    }

    require(path, bytes) {
        if (bytes.byteLength > MAX_PUBLISH_BYTES) {
            throw new Error("Published artifact exceeds the 3 MiB limit");
        }
        const output = this.#outputs.get(path);
        if (!output || output.sha256 !== artifactSha256(bytes)) {
            throw new Error("Output file has no matching run provenance");
        }
        return output.run;
    }

    clear() {
        this.#outputs.clear();
    }
}
