# Local Actions with Unkernel

Local Actions runs commit-scoped checks through the Ladybird Artifact Bus and the air-gapped Unkernel guest. It records runs in the repository's Git metadata. A local bare Git repository works as the push destination.

## Provision the runner

Use Node.js 24+, Git, a local Ladybird MCP instance with full access to the Artifact Bus, and the Alpine Python image for Unkernel. Provision dependencies before disconnecting from the network. Run these commands from the Ladybird checkout.

```sh
npm --prefix Tools/UnkernelSandboxMCP ci
npm --prefix Tools/UnkernelSandboxMCP run setup:alpine-python
```

The setup command prints the image path. In the shell that will run the checks or Git pushes, set `UNKERNEL_DATA_DISK` to that path and `LADYBIRD_MCP_URL` and `LADYBIRD_MCP_TOKEN` to the local browser's endpoint and token. Set `LADYBIRD_MCP_SESSION_ID` only if the browser connection uses a session. The worker requires HTTP on `127.0.0.1`, disables downloads and leaves the optional host directory mount unset. [Unkernel setup](../UnkernelSandboxMCP/README.md)

## Enable checks in a Git repository

Commit `.ladybird/workflows.json` with a `version` of 1, a relative JSON `manifest` path and a list of required nonempty string fields. This example validates an app manifest.

```json
{
  "version": 1,
  "manifest": "ladybird-app.json",
  "required": ["name", "version"]
}
```

Set `"reconciliation": true` in that workflow to add the Reconciliation App loopback test. Set `LADYBIRD_LOCAL_ACTIONS_BINARY` to the absolute path of a local Ladybird executable with Artifact Bus support. The test opens temporary Ladybird profiles and serves the two committed synthetic fixtures at `Examples/ReconciliationApp/tests/fixtures/pedidos.csv` and `pagos.csv` on `127.0.0.1`. It expects the five known reconciliation outcomes in those fixtures. The test uses the application and test harness from the trusted checkout that installed Local Actions.

Both checks must pass for an opted-in commit. Local Actions saves the combined JSON at `results/<sha>/<run-id>.json` under its directory in Git metadata. The result includes the exact pushed SHA, the workflow and checker revisions, both CSV paths and SHA-256 hashes, and the verified report and its provenance. The JSON stays available after the temporary browser profiles close.

Browser startup and connection errors allow a retry for the same SHA on the next push. A failed assertion records a failed check for that SHA and checker revision.

Install the hooks from a trusted Ladybird checkout.

```sh
node /path/to/ladybird/Tools/LocalActions/local-actions.mjs --repo . install
```

By default the gate checks every branch update. Repeat `--branch refs/heads/main` with other full ref names to limit the branches, and use `--timeout 60` to set the push deadline in seconds. This policy is kept in Git metadata. The installer retains existing hooks at the effective `core.hooksPath` and lets an existing `pre-push` veto a push first. If the effective hooks directory is shared or outside the repository, configure a local directory before installing.

- `post-commit` records the exact committed SHA and the digest of its workflow. It can enqueue work while Ladybird is stopped.
- `run` processes pending checks. `run RUN_ID` runs or waits for one run.
- `pre-push` reads the pushed object IDs from Git and waits for each required check. It runs a queued check on demand. The hook exits with 1 for a failed check and with 2 if a result is unavailable or the deadline expires.
- `history` prints the local run IDs, SHAs, workflow revisions, states, and logs. Pass the returned `artifact_id` to Ladybird's `open_artifact_preview` while the browser still retains the artifact.

The host exports just the committed manifest with `git archive`. The guest checks the archive's commit ID, reads the manifest as a regular file, and reports the result to Ladybird. The working tree and repository credentials remain on the host. Git allows a caller to bypass local hooks with `git push --no-verify`. [Git hooks](https://git-scm.com/docs/githooks#_pre_push)

## Publish results to GitHub

After both checks finish and GitHub knows the commit, authenticate GitHub CLI with access to write commit statuses in the destination repository. Run the publisher from the host using the same trusted Local Actions checkout that ran the checks.

Use one publishing clone per destination repository. Its Git worktrees share a publication lock, so only one process can publish at a time. Retry a busy publication once the other process exits.

```sh
node /path/to/ladybird/Tools/LocalActions/local-actions.mjs --repo . \
  publish FULL_COMMIT_SHA --github OWNER/REPO
```

The command verifies the latest saved result for that exact SHA and checker revision against the local run history. It publishes `ladybird/local-actions/manifest` and `ladybird/local-actions/reconciliation` as separate commit statuses. Before publishing verdicts, stale contexts are marked pending for the current run; non-success verdicts are then published before successes. Each status contains the verdict and local run ID. The CSVs, report and credentials stay on the host. If publication stops after any status, rerun the command for the same SHA to complete it. [GitHub commit statuses](https://docs.github.com/en/rest/commits/statuses)

Publication is a separate host step after the check and push. GitHub emits a `status` event on a status change. An Actions workflow configured for that event can run in the destination repository. [GitHub status event](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#status)

## Exercise the full workflow offline

Run this after provisioning. Pass `--require-offline` on Linux in a network namespace with only loopback enabled. The test uses temporary local repositories, runs the real guest and browser, and verifies the pushed refs and run artifacts.

```sh
python3 -B Tools/LocalActions/test_offline.py \
  --ladybird /opt/ladybird/bin/Ladybird \
  --disk "$UNKERNEL_DATA_DISK" \
  --output /tmp/local-actions-evidence \
  --require-offline
```

Run `test_reconciliation.py` with the same `--ladybird`, `--disk`, and `--output` arguments to check both workflow stages against a temporary bare remote. It saves the JSON for a browser startup error, an accepted retry of the same SHA, and a push rejected by reconciliation.
